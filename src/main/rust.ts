import { shell } from 'electron';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InstalledRust, RemoteRust, RuntimeInstallProgress, RustToolId, RustToolState } from '@shared/types';
import { killOnCancel } from './cancel';
import { downloadVerified } from './download';
import { getShellEnv, run } from './env';
import { compare } from './node';
import { newer } from './tools';
import { exe, isLinux, isWin, joinPath, pathKey, removeTemp, TAR } from './platform';
import { runAsRootLinux } from './linuxadmin';
import { dataDir } from './store';
import { githubJson } from './github';

/**
 * Rust, through the official **rustup** in its standard place (~/.rustup and ~/.cargo, or RUSTUP_HOME / CARGO_HOME),
 * so editors (rust-analyzer), terminals and DevCatz share one set of toolchains; rustup also honours a project's
 * rust-toolchain.toml on its own. DevCatz downloads rustup-init (SHA-256 from static.rust-lang.org) when there is
 * none, lists / installs / removes toolchains, adds the WebAssembly target, and installs the CLIs Rust frameworks run
 * with (trunk, dx, cargo-leptos, cargo-tauri) through cargo-binstall's prebuilt binaries. Solana (Agave) and Anchor
 * (through avm) for Anchor programs come from their own installers.
 */

const TRIPLE = isWin
  ? 'x86_64-pc-windows-msvc'
  : `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-${isLinux ? 'unknown-linux-gnu' : 'apple-darwin'}`;
export const WASM_TARGET = 'wasm32-unknown-unknown';

export const cargoHome = () => process.env.CARGO_HOME || join(homedir(), '.cargo');
export const cargoBin = () => join(cargoHome(), 'bin');
/** Agave's installer puts the active Solana release here (on Windows too, under the user folder). */
export const solanaBin = () => join(homedir(), '.local', 'share', 'solana', 'install', 'active_release', 'bin');
const avmBin = () => join(homedir(), '.avm', 'bin');

/**
 * Windows on Arm: Visual Studio's clang (the "C++ Clang tools" of the Build Tools), found by linkerMissing. Crates
 * with C or assembly for aarch64-pc-windows-msvc call `clang` itself — ring (rustls, so Laravel Rust and most web
 * servers) among them — and MSVC alone cannot build them.
 */
let clangBin: string | null = null;

/** Folders the Rust tools live in, for PATH: cargo's bin (rustup, cargo, cargo-installed CLIs), Solana, avm, and Windows on Arm's clang. */
export const rustPathDirs = () => [cargoBin(), solanaBin(), avmBin(), ...(clangBin ? [clangBin] : [])];

export function rustEnv(): Record<string, string> {
  const env = getShellEnv();
  const key = pathKey(env);
  return { [key]: joinPath([...rustPathDirs(), env[key] ?? '']) };
}

export function rustupPath(): string | null {
  const own = join(cargoBin(), exe('rustup'));
  if (existsSync(own)) return own;
  // Homebrew's rustup (brew install rustup) keeps its proxies in the same ~/.cargo/bin once initialised.
  for (const p of isWin ? [] : ['/opt/homebrew/bin/rustup', '/usr/local/bin/rustup']) if (existsSync(p)) return p;
  return null;
}

/** A tool in cargo's bin (or Solana's / avm's folder): its path, or null. */
export function toolPath(bin: string): string | null {
  for (const d of rustPathDirs()) if (existsSync(join(d, exe(bin)))) return join(d, exe(bin));
  return null;
}

async function rustup(args: string[], timeout = 60_000) {
  const bin = rustupPath();
  if (!bin) throw new Error('Rust is not installed: install it on the Rust page (sidebar)');
  return run(bin, args, { timeout, env: rustEnv() });
}

/** Runs a command and hands every output line to `line` (rustup / cargo print progress on stderr). */
function streamLines(cmd: string, args: string[], line: (text: string) => void, cwd?: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true, env: { ...getShellEnv(), ...rustEnv() }, stdio: ['ignore', 'pipe', 'pipe'] });
    killOnCancel(child);
    const feed = (d: Buffer) => d.toString().split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).forEach(line);
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', (e) => line(e.message));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

export async function rustupVersion(): Promise<string | null> {
  if (!rustupPath()) return null;
  const r = await rustup(['--version'], 10_000).catch(() => null);
  return r?.stdout.match(/rustup ([\d.]+)/)?.[1] ?? null;
}

/** Visual Studio's own locator, there once any Visual Studio or Build Tools was installed. */
const vswhere = () => join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');

/**
 * Rust programs need a linker: on macOS the Xcode Command Line Tools', on Windows MSVC's (link.exe from Visual
 * Studio or its Build Tools with the C++ tools), on Linux the system's C compiler (`cc`, build-essential) — without
 * it every build fails.
 */
export async function linkerMissing(arm = false): Promise<boolean> {
  if (isWin) {
    if (!(await vsWithCpp(arm))) return true;
    if (!arm) return false;
    clangBin = await vsClang();
    return !clangBin;
  }
  if (isLinux) return (await run('which', ['cc'], { timeout: 10_000 })).code !== 0;

  return (await run('xcode-select', ['-p'], { timeout: 10_000 })).code !== 0;
}

/** MSVC's C++ tools for the toolchain's own CPU: x64, or ARM64 on a Windows on Arm PC (rustup picks aarch64 there). */
const vcComponent = (arm: boolean) => (arm ? 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' : 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64');

/** Visual Studio's C++ Clang tools: what crates such as ring compile their C with for Windows on Arm. */
const CLANG_COMPONENT = 'Microsoft.VisualStudio.Component.VC.Llvm.Clang';

/** The bin folder of Visual Studio's clang (ARM64 build first), or null when the component is not installed. */
async function vsClang(): Promise<string | null> {
  if (!existsSync(vswhere())) return null;
  const r = await run(vswhere(), ['-latest', '-products', '*', '-requires', CLANG_COMPONENT, '-property', 'installationPath'], { timeout: 15_000 });
  const root = r.stdout.trim();
  if (!root) return null;
  const llvm = join(root, 'VC', 'Tools', 'Llvm');
  return [join(llvm, 'ARM64', 'bin'), join(llvm, 'bin'), join(llvm, 'x64', 'bin')].find((d) => existsSync(join(d, 'clang.exe'))) ?? null;
}

/** The Visual Studio / Build Tools folder that has the C++ tools Rust links with, or null. */
async function vsWithCpp(arm: boolean): Promise<string | null> {
  if (!existsSync(vswhere())) return null;
  const r = await run(vswhere(), ['-latest', '-products', '*', '-requires', vcComponent(arm), '-property', 'installationPath'], { timeout: 15_000 });
  return r.stdout.trim() || null;
}

/** An installed Build Tools (with or without the C++ tools): the installer then modifies it instead of adding another. */
async function buildToolsPath(): Promise<string | null> {
  if (!existsSync(vswhere())) return null;
  const r = await run(vswhere(), ['-latest', '-products', 'Microsoft.VisualStudio.Product.BuildTools', '-property', 'installationPath'], { timeout: 15_000 });
  return r.stdout.trim() || null;
}

/**
 * Windows: Microsoft's Build Tools for Visual Studio with the C++ tools (the MSVC linker and the Windows SDK), what
 * rustup's MSVC toolchain links with. The installer is checked for Microsoft's signature (no checksum is published),
 * asks for administrator rights itself (UAC) and shows its own progress window; a few GB, several minutes.
 */
export async function installBuildTools(progress: (p: RuntimeInstallProgress) => void, arm = false): Promise<void> {
  // Linux: the distribution's C toolchain (cc, the linker) behind the password dialog.
  if (isLinux) {
    progress({ version: 'Build Tools', phase: 'extract', received: 0, total: 0, detail: 'Installing build-essential (password)' });
    const r = await runAsRootLinux(
      'if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential >/dev/null; elif command -v dnf >/dev/null 2>&1; then dnf install -y -q gcc make >/dev/null; else echo "No apt-get or dnf: install a C compiler (gcc) yourself" >&2; exit 1; fi',
    );
    if (!r.ok) throw new Error(r.cancelled ? 'Cancelled at the password prompt' : `Installing the build tools failed: ${r.message}`);
    return;
  }
  const tmp = dataDir(`.buildtools-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    const exePath = join(tmp, 'vs_BuildTools.exe');
    await downloadVerified('https://aka.ms/vs/17/release/vs_BuildTools.exe', exePath, '', (received, total) =>
      progress({ version: 'Build Tools', phase: 'download', received, total }),
    );
    const sig = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$s = Get-AuthenticodeSignature -LiteralPath '${exePath}'; "$($s.Status)|$($s.SignerCertificate.Subject)"`], { timeout: 30_000 });
    const [status, subject = ''] = sig.stdout.trim().split('|');
    if (status !== 'Valid' || !/O=Microsoft Corporation/.test(subject)) throw new Error(`The Build Tools installer is not signed by Microsoft (${status || sig.stderr.trim()}); nothing was run`);
    progress({ version: 'Build Tools', phase: 'extract', received: 0, total: 0, detail: 'Installing the C++ build tools (Visual Studio Installer window)…' });
    const existing = await buildToolsPath();
    const args = [
      ...(existing ? ['modify', '--installPath', `"${existing}"`] : []),
      // --nocache: the downloaded packages (GBs) go once installed; a later modify downloads what it needs.
      ...['--passive', '--wait', '--norestart', '--nocache', '--add', 'Microsoft.VisualStudio.Workload.VCTools', '--add', vcComponent(arm), ...(arm ? ['--add', CLANG_COMPONENT] : []), '--includeRecommended'],
    ]
      .map((a) => `'${a}'`)
      .join(',');
    const ps = `try { $p = Start-Process -FilePath '${exePath}' -ArgumentList ${args} -Verb RunAs -Wait -PassThru; exit $p.ExitCode } catch { Write-Error $_.Exception.Message; exit 1223 }`;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 3 * 3600_000 });
    // 3010: installed, a restart finishes it; 1223: the administrator prompt was declined.
    if (r.code === 1223) throw new Error('Cancelled');
    if (r.code !== 0 && r.code !== 3010) {
      const why = installerReason(r.code) ?? r.stderr.trim();
      throw new Error(`The Build Tools installer stopped (exit ${r.code})${why ? `: ${why}` : ''}`);
    }
    progress({ version: 'Build Tools', phase: 'done', received: 0, total: 0 });
  } finally {
    removeTemp(tmp);
  }
}

/**
 * Why the Visual Studio Installer gave up, in words: its exit code says little (1 for a leftover folder from an
 * install that stopped half way, 0x80070070 for a full disk), its newest log in %TEMP% says what happened.
 */
function installerReason(code: number): string | null {
  if (code === 0x80070070 || code === -2147024784) return 'the disk is full: free a few GB on the system drive and try again';
  try {
    const dir = tmpdir();
    const log = readdirSync(dir).filter((f) => /^dd_installer_\d+\.log$/.test(f)).sort().pop();
    if (!log) return null;
    const lines = readFileSync(join(dir, log), 'utf8').split(/\r?\n/);
    const hit = lines.reverse().find((l) => /cannot be installed to a nonempty directory|not enough (disk )?space|\bError: /i.test(l));
    if (!hit) return null;
    const text = hit.replace(/^\[[^\]]*\]\[[^\]]*\]\s*(Warning:|Error:)?\s*/, '').trim();
    const dirMatch = /nonempty directory '([^']+)'/.exec(text);
    return dirMatch ? `${dirMatch[1]} is left over from an install that stopped half way; delete that folder and try again` : text;
  } catch {
    return null;
  }
}

/** Downloads rustup-init (checksum from static.rust-lang.org) and installs rustup with the stable toolchain. */
export async function installRustup(progress: (p: RuntimeInstallProgress) => void): Promise<void> {
  const base = `https://static.rust-lang.org/rustup/dist/${TRIPLE}/${exe('rustup-init')}`;
  const sumRes = await fetch(`${base}.sha256`);
  if (!sumRes.ok) throw new Error(`static.rust-lang.org: HTTP ${sumRes.status}`);
  const sha = (await sumRes.text()).trim().split(/\s+/)[0];
  const tmp = dataDir(`.rustup-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    const init = join(tmp, exe('rustup-init'));
    await downloadVerified(base, init, sha, (received, total) => progress({ version: 'rustup', phase: 'download', received, total }));
    if (!isWin) {
      chmodSync(init, 0o755);
      await run('xattr', ['-d', 'com.apple.quarantine', init]);
    }
    progress({ version: 'stable', phase: 'extract', received: 0, total: 0, detail: 'Installing the stable toolchain…' });
    // The standard install: ~/.rustup + ~/.cargo, cargo's bin added to the shell profile, so terminals see it too.
    const code = await streamLines(init, ['-y', '--profile', 'default', '--default-toolchain', 'stable'], (detail) =>
      progress({ version: 'stable', phase: 'extract', received: 0, total: 0, detail }),
    );
    if (code !== 0) throw new Error(`rustup-init failed (exit ${code})`);
    progress({ version: 'stable', phase: 'done', received: 0, total: 0 });
  } finally {
    removeTemp(tmp);
  }
}

/** Installed toolchains (`rustup toolchain list`) with their rustc version. */
export async function listInstalled(): Promise<InstalledRust[]> {
  if (!rustupPath()) return [];
  const r = await rustup(['toolchain', 'list'], 20_000).catch(() => null);
  if (!r || r.code !== 0) return [];
  const out: InstalledRust[] = [];
  for (const line of r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    if (/^no installed toolchains/i.test(line)) continue;
    const name = line.split(/\s+/)[0];
    const v = await rustup(['run', name, 'rustc', '--version'], 20_000).catch(() => null);
    out.push({
      name,
      channel: name.replace(`-${TRIPLE}`, ''),
      version: v?.stdout.match(/rustc (\S+)/)?.[1] ?? null,
      isDefault: /\(.*default.*\)/.test(line),
    });
  }
  return out;
}

let remoteCache: { at: number; list: RemoteRust[] } | null = null;

/** stable / beta / nightly, then the last stable releases (rust-lang/rust on GitHub), newest first. */
export async function listRemote(force = false): Promise<RemoteRust[]> {
  if (!force && remoteCache && Date.now() - remoteCache.at < 3600_000) return remoteCache.list;
  const channels: RemoteRust[] = [
    { name: 'stable', note: 'the current release, every six weeks' },
    { name: 'beta', note: 'the next release' },
    { name: 'nightly', note: 'daily builds (some crates need it)' },
  ];
  // The channels are enough when GitHub cannot be reached.
  const rels = await githubJson<{ tag_name: string; prerelease: boolean }[]>('/repos/rust-lang/rust/releases?per_page=12').catch(() => []);
  const versions = rels
    .filter((r) => !r.prerelease && /^\d+\.\d+\.\d+$/.test(r.tag_name))
    .map((r) => r.tag_name)
    .sort((a, b) => compare(b, a))
    .slice(0, 8)
    .map((name) => ({ name, note: null }));
  remoteCache = { at: Date.now(), list: [...channels, ...versions] };
  return remoteCache.list;
}

const TOOLCHAIN = /^(stable|beta|nightly|\d+\.\d+(\.\d+)?)(-[\w.-]+)?$/;

export async function installToolchain(name: string, detail: (line: string) => void): Promise<void> {
  if (!TOOLCHAIN.test(name)) throw new Error(`Invalid toolchain ${name}`);
  const code = await streamLines(rustupPath() ?? 'rustup', ['toolchain', 'install', name, '--profile', 'default'], detail);
  if (code !== 0) throw new Error(`rustup toolchain install ${name} failed (exit ${code})`);
}

export async function uninstallToolchain(name: string): Promise<void> {
  if (!TOOLCHAIN.test(name)) throw new Error(`Invalid toolchain ${name}`);
  const r = await rustup(['toolchain', 'uninstall', name], 120_000);
  if (r.code !== 0) throw new Error(r.stderr.trim() || 'rustup toolchain uninstall failed');
}

export async function setDefault(name: string): Promise<void> {
  if (!TOOLCHAIN.test(name)) throw new Error(`Invalid toolchain ${name}`);
  const r = await rustup(['default', name], 300_000);
  if (r.code !== 0) throw new Error(r.stderr.trim() || 'rustup default failed');
}

/** Targets installed for the default toolchain (wasm32-unknown-unknown for Yew, Leptos, Dioxus …). */
export async function installedTargets(): Promise<string[]> {
  if (!rustupPath()) return [];
  const r = await rustup(['target', 'list', '--installed'], 20_000).catch(() => null);
  return r?.code === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
}

export async function addTarget(target: string, detail: (line: string) => void): Promise<void> {
  if (!/^[\w-]+$/.test(target)) throw new Error(`Invalid target ${target}`);
  const code = await streamLines(rustupPath() ?? 'rustup', ['target', 'add', target], detail);
  if (code !== 0) throw new Error(`rustup target add ${target} failed (exit ${code})`);
}

/** `channel = "1.82"` from rust-toolchain.toml (or the bare rust-toolchain file); rustup applies it by itself. */
export function readToolchainSpec(dir: string): string | null {
  for (const f of ['rust-toolchain.toml', 'rust-toolchain']) {
    try {
      const text = readFileSync(join(dir, f), 'utf8');
      return text.match(/^\s*channel\s*=\s*["']([^"']+)["']/m)?.[1] ?? (f === 'rust-toolchain' && !text.includes('[') ? text.trim() || null : null);
    } catch {
      /* next */
    }
  }
  return null;
}

// ------------------------------------------------------------------ tools

/** The CLIs Rust frameworks run with; `crate` = what cargo-binstall installs. */
export const RUST_TOOLS: { id: RustToolId; label: string; bin: string; crate: string | null; why: string }[] = [
  { id: 'trunk', label: 'Trunk', bin: 'trunk', crate: 'trunk', why: 'Builds and serves WebAssembly frontends: Yew, Sycamore, Leptos (client-side)' },
  { id: 'dioxus-cli', label: 'Dioxus CLI', bin: 'dx', crate: 'dioxus-cli', why: 'dx serve for Dioxus web, desktop and fullstack apps' },
  { id: 'cargo-leptos', label: 'cargo-leptos', bin: 'cargo-leptos', crate: 'cargo-leptos', why: 'cargo leptos watch for Leptos server-side (SSR) apps' },
  { id: 'tauri-cli', label: 'Tauri CLI', bin: 'cargo-tauri', crate: 'tauri-cli', why: 'cargo tauri dev for Tauri desktop apps without a package.json' },
  { id: 'solana', label: 'Solana CLI (Agave)', bin: 'solana', crate: null, why: 'The local validator and keys Anchor programs are built, deployed and tested with' },
  { id: 'anchor', label: 'Anchor (avm)', bin: 'anchor', crate: null, why: 'anchor build / test / localnet for Solana programs, through the Anchor version manager' },
  { id: 'sqlx-cli', label: 'SQLx CLI', bin: 'sqlx', crate: 'sqlx-cli', why: 'sqlx database create / migrate run for SQLx projects (Database tab)' },
  { id: 'sea-orm-cli', label: 'SeaORM CLI', bin: 'sea-orm-cli', crate: 'sea-orm-cli', why: 'Entities generated from the database for SeaORM projects (Database tab)' },
  { id: 'diesel-cli', label: 'Diesel CLI', bin: 'diesel', crate: 'diesel_cli', why: 'diesel setup / migration run for Diesel projects (Database tab)' },
];

/** avm's selected Anchor (~/.avm/.version): read, not `anchor --version` — running Anchor switches Solana (below). */
function avmAnchorVersion(): string | null {
  try {
    return readFileSync(join(homedir(), '.avm', '.version'), 'utf8').trim().match(/^\d+\.\d+\.\d+[\w.-]*$/)?.[0] ?? null;
  } catch {
    return null;
  }
}

export async function toolStates(refresh = false): Promise<RustToolState[]> {
  const states = await Promise.all(
    RUST_TOOLS.filter((t) => !isWin || (t.id !== 'solana' && t.id !== 'anchor')).map(async (t): Promise<RustToolState> => {
      const path = toolPath(t.bin);
      let version: string | null = t.id === 'anchor' && path ? avmAnchorVersion() : null;
      if (path && !version) {
        const args = t.bin.startsWith('cargo-') ? [t.bin.slice(6), '--version'] : ['--version'];
        const r = await run(path, args, { timeout: 15_000, env: rustEnv() }).catch(() => null);
        version = r?.stdout.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] ?? (r?.code === 0 ? '?' : null);
      }
      const latest = path ? await rustToolLatest(t.id, refresh).catch(() => null) : null;
      return { id: t.id, label: t.label, why: t.why, version, installed: !!path, latest, update: !!(version && latest && newer(latest, version)) };
    }),
  );
  // Anchor (1.x) switches Solana to the release it was built for every time it runs (agave-install init), even for
  // --version: a newer Solana would not last, so none is offered while Anchor is installed.
  const anchor = states.find((s) => s.id === 'anchor' && s.installed);
  const solana = states.find((s) => s.id === 'solana');
  if (anchor && solana?.update) {
    solana.update = false;
    solana.note = `Anchor ${anchor.version ?? ''} picks the Solana release it was built for and switches to it each time it runs, so ${solana.latest} is not offered. A project can ask for another in Anchor.toml ([toolchain] solana_version).`.replace('Anchor  ', 'Anchor ');
  }
  return states;
}

const rustLatest = new Map<RustToolId, { at: number; version: string }>();

/** Newest release: crates.io for the cargo CLIs, GitHub for Solana (Agave) and Anchor; cached 6 hours unless `refresh`. */
export async function rustToolLatest(id: RustToolId, refresh = false): Promise<string | null> {
  const hit = rustLatest.get(id);
  if (hit && !refresh && Date.now() - hit.at < 6 * 3600_000) return hit.version;
  const tool = RUST_TOOLS.find((t) => t.id === id);
  let version: string | null = null;
  if (id === 'solana') version = (await latestRelease('anza-xyz/agave')).tag.replace(/^v/, '');
  else if (id === 'anchor') version = (await latestRelease('solana-foundation/anchor')).tag.replace(/^v/, '');
  else if (tool?.crate) {
    // crates.io turns away requests without a User-Agent.
    const res = await fetch(`https://crates.io/api/v1/crates/${tool.crate}`, { headers: { 'User-Agent': 'DevCatz (https://catzoid.com)' } });
    if (res.ok) version = ((await res.json()) as { crate?: { max_stable_version?: string } }).crate?.max_stable_version ?? null;
  }
  if (version) rustLatest.set(id, { at: Date.now(), version });
  return version;
}

/** Installed Rust tools with a newer release (the automatic check). */
export async function rustToolUpdates(): Promise<{ id: RustToolId; label: string; from: string; to: string }[]> {
  const out: { id: RustToolId; label: string; from: string; to: string }[] = [];
  for (const s of await toolStates(true)) if (s.update && s.version && s.latest) out.push({ id: s.id, label: s.label, from: s.version, to: s.latest });
  return out;
}

interface GhAsset {
  name: string;
  browser_download_url: string;
  digest?: string;
}

async function latestRelease(repo: string): Promise<{ tag: string; assets: GhAsset[] }> {
  const rel = await githubJson<{ tag_name: string; assets: GhAsset[] }>(`/repos/${repo}/releases/latest`);
  return { tag: rel.tag_name, assets: rel.assets };
}

/** cargo-binstall (prebuilt binaries instead of compiling each CLI for minutes), from its GitHub release. */
async function ensureBinstall(detail: (line: string) => void): Promise<string> {
  const have = toolPath('cargo-binstall');
  if (have) return have;
  const rel = await latestRelease('cargo-bins/cargo-binstall');
  const asset = rel.assets.find((a) => a.name === `cargo-binstall-${TRIPLE}.zip`) ?? rel.assets.find((a) => a.name === `cargo-binstall-${TRIPLE}.tgz`);
  if (!asset?.digest?.startsWith('sha256:')) throw new Error('No cargo-binstall build with a checksum for this computer');
  const tmp = dataDir(`.binstall-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    detail(`Downloading cargo-binstall ${rel.tag}…`);
    const archive = join(tmp, asset.name);
    await downloadVerified(asset.browser_download_url, archive, asset.digest.slice(7), () => {});
    // bsdtar unpacks both the .zip and the .tgz (Windows 10+ ships it as tar.exe).
    const r = await run(TAR, ['-xf', archive, '-C', tmp]);
    if (r.code !== 0) throw new Error(`Unpacking cargo-binstall failed: ${r.stderr.trim()}`);
    const found = readdirSync(tmp).find((f) => f === exe('cargo-binstall'));
    if (!found) throw new Error('cargo-binstall was not in its archive');
    mkdirSync(cargoBin(), { recursive: true });
    const dest = join(cargoBin(), found);
    rmSync(dest, { force: true });
    renameSync(join(tmp, found), dest);
    if (!isWin) {
      chmodSync(dest, 0o755);
      await run('xattr', ['-d', 'com.apple.quarantine', dest]);
    }
    return dest;
  } finally {
    removeTemp(tmp);
  }
}

/** Solana's own docs send Windows to WSL: Anchor and the local validator are built for Linux and macOS. */
export const SOLANA_WIN = 'Solana and Anchor run on Windows inside WSL (Windows Subsystem for Linux), as their docs say; DevCatz installs them on macOS';

/** Solana's installer (agave-install-init, checksum from the GitHub release), which fetches the stable release. */
const solanaInstallDir = () => join(homedir(), '.local', 'share', 'solana', 'install');
async function activeSolana(): Promise<string | null> {
  const solana = toolPath('solana');
  return solana ? ((await run(solana, ['--version'], { timeout: 15_000, env: rustEnv() })).stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null) : null;
}
/** Points Agave's install at an unpacked release: explicit_release in config.yml, and the active_release link. */
function activateSolana(version: string): boolean {
  const release = join(solanaInstallDir(), 'releases', version, 'solana-release');
  if (!existsSync(join(release, 'bin'))) return false;
  const config = join(homedir(), '.config', 'solana', 'install', 'config.yml');
  if (existsSync(config)) {
    const text = readFileSync(config, 'utf8');
    if (/^explicit_release:/m.test(text)) writeFileSync(config, text.replace(/^explicit_release:.*$/m, `explicit_release: !Semver ${version}`));
  }
  const active = join(solanaInstallDir(), 'active_release');
  rmSync(active, { force: true, recursive: false });
  symlinkSync(release, active);
  return true;
}

async function installSolana(detail: (line: string) => void): Promise<void> {
  const rel = await latestRelease('anza-xyz/agave');
  if (isWin) throw new Error(SOLANA_WIN);
  const asset = rel.assets.find((a) => a.name === exe(`agave-install-init-${TRIPLE}`));
  if (!asset?.digest?.startsWith('sha256:')) throw new Error(`No Solana installer with a checksum for this computer (Agave ${rel.tag})`);
  const tmp = dataDir(`.agave-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    detail(`Downloading the Solana installer (Agave ${rel.tag})…`);
    const init = join(tmp, asset.name);
    await downloadVerified(asset.browser_download_url, init, asset.digest.slice(7), () => {});
    if (!isWin) {
      chmodSync(init, 0o755);
      await run('xattr', ['-d', 'com.apple.quarantine', init]);
    }
    // The plain version: given "v4.4.0" the installer kept the release it was pinned to (config.yml explicit_release)
    // and only downloaded the new one. --no-modify-path: DevCatz puts Solana's folder on the PATH itself.
    const version = rel.tag.replace(/^v/, '');
    const code = await streamLines(init, ['--no-modify-path', version], detail);
    // Seen three times on a Mac pinned to 4.1.2: the installer unpacked 4.4.0 but pointed active_release back at the
    // pinned release (and may exit with an error after that). With the new release unpacked, DevCatz finishes it as the
    // installer would: the pin (config.yml) and the link to the new release.
    if ((await activeSolana()) !== version && activateSolana(version)) detail(`Switched the active Solana release to ${version}`);
    else if (code !== 0) throw new Error(`The Solana installer failed (exit ${code})`);
    const active = await activeSolana();
    if (active !== version) throw new Error(`The Solana installer finished, but the active release is ${active ?? 'missing'}, not ${version}`);
  } finally {
    removeTemp(tmp);
  }
}

/** Anchor through avm (its version manager, compiled by cargo: a few minutes), then the latest Anchor. */
async function installAnchor(detail: (line: string) => void): Promise<void> {
  if (isWin) throw new Error(SOLANA_WIN);
  const cargo = toolPath('cargo');
  if (!cargo) throw new Error('Rust is not installed: install it first');
  if (!toolPath('avm')) {
    detail('Compiling avm, the Anchor version manager (a few minutes)…');
    const code = await streamLines(cargo, ['install', '--git', 'https://github.com/solana-foundation/anchor', 'avm', '--locked', '--force'], detail);
    if (code !== 0) throw new Error(`cargo install avm failed (exit ${code})`);
  }
  const avm = toolPath('avm')!;
  for (const args of [['install', 'latest'], ['use', 'latest']]) {
    const code = await streamLines(avm, args, detail);
    if (code !== 0) throw new Error(`avm ${args.join(' ')} failed (exit ${code})`);
  }
}

export async function installTool(id: RustToolId, detail: (line: string) => void): Promise<void> {
  const tool = RUST_TOOLS.find((t) => t.id === id);
  if (!tool) throw new Error(`Unknown tool ${id}`);
  if (id === 'solana') await installSolana(detail);
  else if (id === 'anchor') await installAnchor(detail);
  else {
    if (!toolPath('cargo')) throw new Error('Rust is not installed: install it first');
    const binstall = await ensureBinstall(detail);
    // Prebuilt when the crate publishes one for this computer's own architecture (never an Intel build under Rosetta on
    // Apple silicon); otherwise cargo-binstall compiles it (cargo install) itself.
    const code = await streamLines(binstall, ['--no-confirm', '--locked', '--targets', TRIPLE, tool.crate!], detail);
    if (code !== 0) throw new Error(`Installing ${tool.label} failed (exit ${code})`);
  }
  // As for Solana once: an update that leaves the old version active is a failure, not a success.
  const state = (await toolStates(true)).find((t) => t.id === id);
  if (state?.update) throw new Error(`${tool.label} is still ${state.version} after the update (the latest is ${state.latest})`);
}

/**
 * Removes a tool: cargo-installed CLIs with `cargo uninstall`; Solana's install folder (~/.local/share/solana/install)
 * and Anchor's (avm itself and ~/.avm) go to the Trash, so they can be put back.
 */
export async function uninstallTool(id: RustToolId): Promise<void> {
  const tool = RUST_TOOLS.find((t) => t.id === id);
  if (!tool) throw new Error(`Unknown tool ${id}`);
  if (id === 'solana' || id === 'anchor') {
    const dir = id === 'solana' ? join(homedir(), '.local', 'share', 'solana', 'install') : join(homedir(), '.avm');
    if (id === 'anchor' && toolPath('cargo')) await run(toolPath('cargo')!, ['uninstall', 'avm'], { timeout: 120_000, env: rustEnv() }).catch(() => null);
    if (existsSync(dir)) await shell.trashItem(dir);
    return;
  }
  if (!tool.crate) throw new Error(`${tool.label} cannot be removed here`);
  const cargo = toolPath('cargo');
  if (!cargo) throw new Error('Rust is not installed');
  const r = await run(cargo, ['uninstall', tool.crate], { timeout: 120_000, env: rustEnv() });
  // Installed some other way (a prebuilt copied in): the file itself.
  if (r.code !== 0) {
    const path = toolPath(tool.bin);
    if (!path) throw new Error(r.stderr.trim() || 'cargo uninstall failed');
    rmSync(path, { force: true });
  }
}

/** Newest first, stable before beta before nightly. */
export function sortInstalled(list: InstalledRust[]): InstalledRust[] {
  const rank = (c: string) => (c.startsWith('stable') ? 0 : c.startsWith('beta') ? 1 : c.startsWith('nightly') ? 2 : 3);
  return [...list].sort((a, b) => rank(a.channel) - rank(b.channel) || compare(b.version ?? '0', a.version ?? '0'));
}
