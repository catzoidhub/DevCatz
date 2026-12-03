import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { killOnCancel } from './cancel';
import { isLinux, isWin, joinPath, pathKey, splitPath } from './platform';

/**
 * Apps launched from Finder get a bare PATH (/usr/bin:/bin:…), so `bun`,
 * `docker` or nvm's `node` would not be found. Read the environment of the
 * user's interactive login shell once, the way a terminal would see it.
 */
let shellEnv: NodeJS.ProcessEnv | null = null;

/**
 * Markers of an AI coding agent (Claude Code, Cursor, Codex, Gemini CLI …)
 * that DevCatz inherits when it is opened from such a session. Tools read
 * them: Astro 7 then runs `astro dev` in the background and exits, so the
 * site looks stopped. DevCatz's sites are not run by an agent: drop them.
 */
const AGENT_ENV = /^(CLAUDECODE|CLAUDE_CODE_\w+|CLAUDE_AGENT_SDK_\w+|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_PREVIEW_\w+|AI_AGENT|CURSOR_AGENT|CURSOR_TRACE_ID|CODEX_\w+|GEMINI_CLI|AIDER_\w+|REPL_ID)$/;
export function stripAgentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const k of Object.keys(env)) if (AGENT_ENV.test(k)) delete env[k];
  return env;
}
stripAgentEnv(process.env);

export async function loadShellEnv(): Promise<NodeJS.ProcessEnv> {
  if (shellEnv) return shellEnv;
  if (isWin) {
    // Windows gives a GUI app the user's full environment (Path from the registry): no login shell to ask.
    const env: NodeJS.ProcessEnv = { ...process.env };
    const key = pathKey(env);
    const home = env.USERPROFILE ?? '';
    // Last: DoCatz's docker / compose (~/.docatz/bin, on the Path only when the user chose so in DoCatz), so compose
    // runs on DoCatz alone too; a docker found earlier on the Path (Docker Desktop's) still comes first.
    const extra = [`${home}\\.bun\\bin`, `${env.ProgramFiles ?? 'C:\\Program Files'}\\nodejs`, `${env.ProgramFiles ?? 'C:\\Program Files'}\\Git\\cmd`, `${home}\\.docatz\\bin`];
    const parts = splitPath(env[key]);
    for (const p of extra) if (!parts.some((x) => x.toLowerCase() === p.toLowerCase())) parts.push(p);
    env[key] = joinPath(parts);
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    shellEnv = stripAgentEnv(env);
    await userPath().catch(() => undefined);
    return shellEnv;
  }
  const shell = process.env.SHELL || '/bin/zsh';
  const marker = '__MRCATZ_HERD_ENV__';
  const output = await new Promise<string>((resolve) => {
    execFile(
      shell,
      ['-ilc', `echo ${marker}; env; echo ${marker}`],
      { timeout: 8000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, DISABLE_AUTO_UPDATE: 'true' } },
      (_err, stdout) => resolve(stdout ?? ''),
    );
  });
  const env: NodeJS.ProcessEnv = { ...process.env };
  const body = output.split(marker)[1];
  if (body) {
    for (const line of body.split('\n')) {
      const i = line.indexOf('=');
      if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
    }
  }
  // Common install locations, in case the shell profile could not be read.
  const extra = [`${env.HOME}/.bun/bin`, '/opt/homebrew/bin', '/usr/local/bin', '/opt/orbstack/bin', `${env.HOME}/.docatz/bin`];
  const parts = (env.PATH ?? '').split(':').filter(Boolean);
  for (const p of extra) if (!parts.includes(p)) parts.push(p);
  env.PATH = parts.join(':');
  // Electron sets these for itself; children must not inherit them.
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  stripAgentEnv(env);
  shellEnv = env;
  return env;
}

export function getShellEnv(): NodeJS.ProcessEnv {
  return shellEnv ?? process.env;
}

/** Runs a command with the login-shell environment and collects its output. */
export function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeout?: number; env?: Record<string, string> } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { cwd: opts.cwd, env: { ...getShellEnv(), ...opts.env }, timeout: opts.timeout ?? 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
    killOnCancel(child);
  });
}

/**
 * Windows: puts `dir` first in (or takes it out of) the user's own Path (HKCU\Environment, no administrator rights).
 * New terminals see it; DevCatz's own environment is updated too. The folder goes in through an environment variable,
 * so no path reaches PowerShell's parser.
 */
let userPathDirs: string[] | null = null;

/** Windows: the folders in the user's own Path (registry), lower-cased without trailing slashes; read once, then kept. */
export async function userPath(): Promise<string[]> {
  if (userPathDirs) return userPathDirs;
  // reg.exe answers in milliseconds; PowerShell took up to 31 s to start cold, and the window waited for it (2026-11-18).
  const r = await run('reg.exe', ['query', 'HKCU\\Environment', '/v', 'Path'], { timeout: 20_000 });
  const raw = r.stdout.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im)?.[1]?.trim() ?? '';
  // REG_EXPAND_SZ keeps %USERPROFILE% and the like: expanded the way Windows does.
  const expanded = raw.replace(/%([^%]+)%/g, (all, name: string) => {
    const k = Object.keys(process.env).find((x) => x.toLowerCase() === name.toLowerCase());
    return k ? (process.env[k] ?? all) : all;
  });
  userPathDirs = expanded.split(';').filter(Boolean).map((d) => d.replace(/[\\/]+$/, '').toLowerCase());
  return userPathDirs;
}
export const userPathHas = (dir: string): boolean => !!userPathDirs?.includes(dir.replace(/[\\/]+$/, '').toLowerCase());

// ---- macOS / Linux: the shell startup files (TODO §39, "Add to Path" on every platform)

const RC_BEGIN = '# >>> DevCatz: its runtimes first on the PATH (Remove from PATH in DevCatz → Runtimes takes it out) >>>';
const RC_END = '# <<< DevCatz <<<';

/** The startup files DevCatz writes the PATH line to: the user's shell's, plus the other common ones that exist. */
function rcFiles(): { file: string; fish: boolean }[] {
  const home = homedir();
  const shell = (process.env.SHELL ?? '').split('/').pop() ?? '';
  const want = new Set<string>();
  // zsh: macOS's default shell; bash: most Linux distributions'. .profile: the login environment (apps started from
  // the desktop menu, VS Code's terminal on Linux).
  if (shell === 'zsh' || !isLinux) want.add('.zshrc');
  if (shell === 'bash' || isLinux) want.add('.bashrc');
  if (isLinux) want.add('.profile');
  for (const f of ['.zshrc', '.bashrc', '.bash_profile', '.zprofile']) if (existsSync(join(home, f))) want.add(f);
  const out = [...want].map((f) => ({ file: join(home, f), fish: false }));
  if (shell === 'fish' || existsSync(join(home, '.config', 'fish'))) out.push({ file: join(home, '.config', 'fish', 'conf.d', 'devcatz.fish'), fish: true });
  return out;
}

/** The PATH block for one startup file. */
const rcBlock = (dir: string, fish: boolean): string => `${RC_BEGIN}\n${fish ? `fish_add_path --global --prepend "${dir}"` : `export PATH="${dir}:$PATH"`}\n${RC_END}\n`;

/** A startup file without DevCatz's block. */
function withoutBlock(text: string): string {
  const a = text.indexOf(RC_BEGIN);
  if (a < 0) return text;
  const b = text.indexOf(RC_END, a);
  const end = b < 0 ? text.length : b + RC_END.length + (text[b + RC_END.length] === '\n' ? 1 : 0);
  return (text.slice(0, a).replace(/\n+$/, '\n') + text.slice(end)).replace(/^\n+$/, '');
}

/** macOS / Linux: DevCatz's PATH line is in the user's shell startup files. */
export function rcHasPath(dir: string): boolean {
  if (isWin) return false;
  return rcFiles().some(({ file }) => {
    try {
      const text = readFileSync(file, 'utf8');
      return text.includes(RC_BEGIN) && text.includes(dir);
    } catch {
      return false;
    }
  });
}

/** macOS / Linux: adds (at the end, so it comes before nvm's / Homebrew's / apt's) or removes the PATH block. */
function setRcPath(dir: string, on: boolean): void {
  for (const { file, fish } of rcFiles()) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      /* not there yet */
    }
    if (fish) {
      if (on) {
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, rcBlock(dir, true));
      } else rmSync(file, { force: true });
      continue;
    }
    const rest = withoutBlock(text);
    if (!on && rest === text) continue;
    if (!on && !existsSync(file)) continue;
    writeFileSync(file, on ? `${rest}${rest && !rest.endsWith('\n') ? '\n' : ''}${rest ? '\n' : ''}${rcBlock(dir, false)}` : rest);
  }
}

export async function setUserPath(dir: string, on: boolean): Promise<void> {
  if (!isWin) {
    setRcPath(dir, on);
    const env = getShellEnv();
    const rest = splitPath(env.PATH).filter((p) => p.replace(/\/+$/, '') !== dir.replace(/\/+$/, ''));
    env.PATH = joinPath(on ? [dir, ...rest] : rest);
    return;
  }
  const script = [
    "$d = $env:DEVCATZ_DIR.TrimEnd('\\')",
    "$cur = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "$parts = @(($cur -split ';') | Where-Object { $_ -and ($_.TrimEnd('\\') -ne $d) })",
    `if ($env:DEVCATZ_ON -eq '1') { $parts = @($d) + $parts }`,
    "[Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')",
  ].join('; ');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { DEVCATZ_DIR: dir, DEVCATZ_ON: on ? '1' : '0' }, timeout: 30_000 });
  if (r.code !== 0) throw new Error(`Could not change your Path: ${r.stderr.trim() || `exit ${r.code}`}`);
  const env = getShellEnv();
  const key = pathKey(env);
  const rest = splitPath(env[key]).filter((p) => p.replace(/[\\/]+$/, '').toLowerCase() !== dir.toLowerCase());
  env[key] = joinPath(on ? [dir, ...rest] : rest);
  userPathDirs = null;
  await userPath();
}

/** Where `bin` is on the PATH of `env` (`command -v` / `where`), or null. */
export async function findCommand(bin: string, env: Record<string, string> = {}): Promise<string | null> {
  const r = isWin ? await run('where.exe', [bin], { env, timeout: 5000 }) : await run('/bin/sh', ['-c', `command -v ${bin}`], { env, timeout: 5000 });
  return r.code === 0 ? r.stdout.trim().split(/\r?\n/)[0] || null : null;
}

/** Whether `bin` is on the PATH of `env` (`command -v` on macOS, `where` on Windows). */
export async function hasCommand(bin: string, env: Record<string, string> = {}): Promise<boolean> {
  if (isWin) return (await run('where.exe', [bin], { env, timeout: 5000 })).code === 0;
  return (await run('/bin/sh', ['-c', `command -v ${bin}`], { env, timeout: 5000 })).code === 0;
}

/**
 * `a | b`: a's stdout into b's stdin (a database dump into its client). Rejects with the stderr of whichever
 * failed; `timeout` (default 30 min) kills both.
 */
export function pipeCommands(a: [string, string[]], b: [string, string[]], env: Record<string, string> = {}, timeout = 30 * 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const full = { ...getShellEnv(), ...env };
    const pa = spawn(a[0], a[1], { env: full, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const pb = spawn(b[0], b[1], { env: full, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    pa.stdout.pipe(pb.stdin);
    let errA = '';
    let errB = '';
    pa.stderr.on('data', (d) => (errA = (errA + d).slice(-4000)));
    pb.stderr.on('data', (d) => (errB = (errB + d).slice(-4000)));
    pb.stdin.on('error', () => undefined); // b died first: a's broken pipe is reported through b's exit
    const timer = setTimeout(() => {
      pa.kill();
      pb.kill();
    }, timeout);
    const closed = (p: typeof pa | typeof pb) => new Promise<number | null>((res, rej) => (p.on('error', rej), p.on('close', res)));
    const name = (p: string) => p.split(/[\\/]/).pop();
    const last = (t: string) => t.trim().split('\n').slice(-3).join(' ');
    // Both must finish: a dump that fails half-way would otherwise look like a short but successful restore.
    Promise.all([closed(pa), closed(pb)])
      .then(([codeA, codeB]) => {
        clearTimeout(timer);
        if (codeA !== 0) reject(new Error(`${name(a[0])} failed: ${last(errA)}`));
        else if (codeB !== 0) reject(new Error(`${name(b[0])} failed: ${last(errB)}`));
        else resolve();
      })
      .catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
  });
}

/** True when something accepts TCP connections on localhost:port (IPv4 or IPv6). */
export function isPortOpen(port: number, timeout = 400): Promise<boolean> {
  const tryHost = (host: string) =>
    new Promise<boolean>((resolve) => {
      const socket = connect({ host, port });
      const done = (ok: boolean) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeout, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    });
  return tryHost('127.0.0.1').then((ok) => ok || tryHost('::1'));
}

/** `name (pid 123)` of the process listening on a TCP port, if lsof can see it. */
export async function portOwner(port: number): Promise<string | null> {
  if (isWin) {
    // netstat -ano: the PID listening on the port, then its image name.
    const { stdout } = await run('netstat', ['-ano', '-p', 'TCP']);
    const pid = stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).find((c) => c[3] === 'LISTENING' && c[1]?.endsWith(`:${port}`))?.[4];
    if (!pid) return null;
    const t = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
    return `${t.stdout.match(/^"([^"]+)"/)?.[1] ?? 'process'} (pid ${pid})`;
  }
  const { stdout } = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc']);
  const pid = stdout.match(/^p(\d+)/m)?.[1];
  const name = stdout.match(/^c(.+)$/m)?.[1];
  return pid ? `${name ?? 'process'} (pid ${pid})` : null;
}

/**
 * Windows: another program holding a port on both loopbacks (127.0.0.1 / 0.0.0.0 and ::1 / ::), so port forwarding
 * cannot listen there — e.g. wslrelay.exe when a WSL distro or Docker Desktop publishes 443. The IP Helper's own
 * forwarding (svchost) and DevCatz do not count. `name (pid 123)`, or null when either loopback is free.
 */
export async function winPortBlocker(port: number): Promise<string | null> {
  if (!isWin) return null;
  const rows = [
    ...(await run('netstat', ['-ano', '-p', 'TCP'], { timeout: 10_000 })).stdout.split(/\r?\n/),
    ...(await run('netstat', ['-ano', '-p', 'TCPv6'], { timeout: 10_000 })).stdout.split(/\r?\n/),
  ]
    .map((l) => l.trim().split(/\s+/))
    .filter((c) => c[3] === 'LISTENING' && c[1]?.endsWith(`:${port}`));
  const v4 = rows.find((c) => /^(127\.0\.0\.1|0\.0\.0\.0):/.test(c[1]));
  const v6 = rows.find((c) => /^\[(::1|::)\]:/.test(c[1]));
  if (!v4 || !v6) return null;
  const names = await Promise.all(
    [...new Set([v4[4], v6[4]])].map(async (pid) => ({ pid, name: (await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 10_000 })).stdout.match(/^"([^"]+)"/)?.[1] ?? 'process' })),
  );
  const other = names.find((n) => !/^(svchost|DevCatz)\.exe$/i.test(n.name) && Number(n.pid) !== process.pid);
  return other ? `${other.name} (pid ${other.pid})` : null;
}

/** Who has a UDP port (DNS): Windows — netstat, plus the service inside svchost; macOS — lsof. */
export async function udpPortOwner(port: number, host?: string): Promise<{ name: string; pid: string; service?: string } | null> {
  if (isWin) {
    const { stdout } = await run('netstat', ['-ano', '-p', 'UDP']);
    const rows = stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((c) => c[0] === 'UDP');
    // The program on that very address first (127.53.0.1:53), else whoever has the port on every address.
    const pid = (rows.find((c) => host && c[1] === `${host}:${port}`) ?? rows.find((c) => c[1]?.endsWith(`:${port}`)))?.[3];
    if (!pid) return null;
    const t = await run('tasklist', ['/SVC', '/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
    const m = t.stdout.match(/^"([^"]+)","\d+","([^"]*)"/);
    const service = m?.[2] && m[2] !== 'N/A' ? m[2] : undefined;
    return { name: m?.[1] ?? 'process', pid, service };
  }
  const { stdout } = await run('lsof', ['-nP', `-iUDP:${port}`, '-Fpc']);
  const pid = stdout.match(/^p(\d+)/m)?.[1];
  return pid ? { name: stdout.match(/^c(.+)$/m)?.[1] ?? 'process', pid } : null;
}

/** True when something listens on host:port (one address only, unlike isPortOpen). */
export function isListening(host: string, port: number, timeout = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
