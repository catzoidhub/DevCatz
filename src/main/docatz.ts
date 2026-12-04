import { docatzAvailable, otherEngineName } from './docker';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, shell } from 'electron';
import type { DbCatzState, TaskProgress } from '@shared/types';
import { installCatzoidApp, installSteps, catzoidAppPaths, findCatzoidApp, openCatzoidApp } from './companion';
import { isSvcKind } from './svcdocker';
import { run } from './env';
import { isMac, isWin } from './platform';

/**
 * DevCatz → DoCatz (the Catzoid container manager; DoCatz TODO #22 / #23): "Open in DoCatz" on a site's Docker tab.
 * `docatz://compose?path=<compose file>` opens that compose project in DoCatz (its containers, logs, rebuild);
 * `docatz://open?site=<site id>` the site's containers. DoCatz is also the container engine DevCatz recommends.
 * When DoCatz is not installed, `install()` downloads the latest release (checksum verified), installs it and opens
 * the link there — the same Download & Install as DBCatz and DialCatz.
 */

export const DOCATZ_REPO = 'catzoidhub/DoCatz';

/**
 * DoCatz's bridge.json (in DoCatz's data folder): its proxy ports (`proxy: { httpsPort, httpPort }`) and its engine
 * (`engine: "running" | "stopped"`). Read at most every few seconds (route updates and status checks are frequent).
 * DOCATZ_BRIDGE points elsewhere, for tests.
 */
type DocatzBridge = { proxy?: { httpPort?: number; httpsPort?: number }; engine?: string; asleep?: boolean; engineEndpoint?: string; containers?: { project?: string; service?: string; url?: string | null }[] };
let bridgeCache: { at: number; value: DocatzBridge | null } = { at: 0, value: null };
function docatzBridge(): DocatzBridge | null {
  if (Date.now() - bridgeCache.at < 5000) return bridgeCache.value;
  let value = null;
  try {
    value = JSON.parse(readFileSync(process.env.DOCATZ_BRIDGE || join(app.getPath('appData'), 'DoCatz', 'bridge.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    /* DoCatz not installed, or not started yet */
  }
  // macOS / Windows: DoCatz's own process answers its socket / pipe (and wakes the engine from its sleep). DoCatz
  // closed while asleep leaves `engine: running, asleep: true` behind, and DevCatz then sent Up to a socket nothing
  // listened on ("Cannot connect to the Docker daemon at unix:///…/.docatz/run/docker.sock", 2026-12-03). Not on Linux:
  // there the engine can be the system's dockerd, woken by systemd without DoCatz.
  if (value && (value.engine === 'running' || value.asleep) && (isMac || isWin) && !docatzProcessRunning()) value = { ...value, engine: 'stopped', asleep: false };
  bridgeCache = { at: Date.now(), value };
  return value;
}

/** Whether DoCatz's app is running (macOS / Windows). Unknown (the check itself failed) counts as running. */
function docatzProcessRunning(): boolean {
  try {
    if (isWin) return /DoCatz\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq DoCatz.exe', '/NH'], { encoding: 'utf8', timeout: 5000, windowsHide: true }));
    try {
      execFileSync('pgrep', ['-x', 'DoCatz'], { stdio: 'ignore', timeout: 5000 });
    } catch (e) {
      if ((e as { status?: number }).status !== 1) throw e;
      // A development run of DoCatz is named Electron: its processes still carry DoCatz's data folder.
      execFileSync('pgrep', ['-f', 'user-data-dir=.*/Application Support/DoCatz( |$)'], { stdio: 'ignore', timeout: 5000 });
    }
    return true;
  } catch (e) {
    // pgrep exits 1 when nothing matches; anything else (no pgrep, a timeout) says nothing.
    return isMac ? (e as { status?: number }).status !== 1 : true;
  }
}

/** DoCatz's proxy HTTP port, or null when DoCatz has not published one. */
export function docatzProxyPort(): number | null {
  const p = Number(docatzBridge()?.proxy?.httpPort);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : null;
}

/** A container's DoCatz address as DoCatz names it (users can rename the part before .docatz.<tld>); null = not listed. */
export function docatzContainerUrl(project: string, service: string): string | null {
  return docatzBridge()?.containers?.find((c) => c.project === project && c.service === service)?.url ?? null;
}

/**
 * DoCatz's own .env for a compose project (Dokploy-style, `<DoCatz data>/env/<project>.env`, 0600), which DoCatz applies
 * when it runs the project; null when there is none. DOCATZ_DATA points elsewhere, for tests.
 */
export function docatzEnvFile(project: string): string | null {
  const file = docatzEnvPath(project);
  return file && existsSync(file) ? file : null;
}

/** Where DoCatz keeps a compose project's .env (whether or not it exists yet); null for a name DoCatz would refuse. */
export function docatzEnvPath(project: string): string | null {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(project)) return null;
  return join(process.env.DOCATZ_DATA || join(app.getPath('appData'), 'DoCatz'), 'env', `${project}.env`);
}

/** DoCatz's own HTTPS port (its names answer there when :443 is not forwarded), default 8743. */
export function docatzHttpsPort(): number {
  const p = Number(docatzBridge()?.proxy?.httpsPort);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : 8743;
}

/**
 * The docker endpoint DoCatz's engine listens on (`engineEndpoint` in bridge.json, e.g. unix:///var/run/docker.sock
 * when DoCatz on Linux uses the system's Docker — DoCatz #101), null when it does not say.
 */
export const docatzEngineEndpoint = (): string | null => docatzBridge()?.engineEndpoint ?? null;

/** DoCatz's engine as its bridge.json says: running / stopped, null when DoCatz is not there. */
export function docatzEngine(): 'running' | 'stopped' | null {
  const e = docatzBridge()?.engine;
  return e === 'running' ? 'running' : e ? 'stopped' : null;
}
/**
 * DoCatz's engine is asleep (Lite's idle sleep, Windows Lite's stopped distro, Linux on-demand: Catzoid #95 level 2,
 * DoCatz #106 / #107): bridge.json says `asleep: true` with `engine: "running"`. The first connection to its socket or
 * pipe wakes it, so nothing DevCatz does in the background may touch it then (§47) — only what the user starts.
 */
export const docatzAsleep = (): boolean => docatzBridge()?.asleep === true;

const APP_PATHS = catzoidAppPaths('DoCatz');
const BUNDLE_ID = 'com.mrcatz.docatz';

export class DoCatz {
  private task: TaskProgress | null = null;
  private abort: AbortController | null = null;
  onChange: () => void = () => undefined;

  /** Where DoCatz was last found (see locate). */
  private found: string | null = APP_PATHS.find((p) => existsSync(p)) ?? null;

  /** Where DoCatz is installed (the .app, the .exe, the AppImage), null when it is not: Monitoring measures it. */
  installedPath(): string | null {
    return this.found;
  }

  /** Where DoCatz is: the usual folders, the app that opens docatz:// links, then Spotlight by bundle id. */
  async locate(): Promise<string | null> {
    const path = await findCatzoidApp('DoCatz', 'docatz', BUNDLE_ID);
    if (path !== this.found) {
      this.found = path;
      this.onChange();
    }
    return path;
  }

  state(): DbCatzState {
    return { installed: this.found !== null, task: this.task, engine: docatzEngine(), forGateways: docatzAvailable(), otherEngine: otherEngineName() };
  }

  /** A compose file (absolute path) → its compose project; else the site's containers. */
  link(siteId: string, composePath?: string | null): string {
    if (!/^[\w-]{1,64}$/.test(siteId)) throw new Error('Invalid site id');
    return composePath ? `docatz://compose?${new URLSearchParams({ path: composePath, site: siteId })}` : `docatz://open?${new URLSearchParams({ site: siteId })}`;
  }

  /** Opens DoCatz at a site's compose project; false when DoCatz is not installed (the window then offers the install). */
  async open(siteId: string, composePath?: string | null): Promise<boolean> {
    const link = this.link(siteId, composePath);
    const path = await this.locate();
    if (!path) return false;
    // On a Mac `open -a` hands the link to this very copy; on Windows the .exe gets it.
    await openCatzoidApp(path, link);
    return true;
  }

  /**
   * DoCatz's DevCatz Services group at one of DevCatz's gateways (`docatz://gateways?kind=<kind>`; on Windows the Docker ones run
   * there); false when DoCatz is not installed.
   */
  async openGateway(kind: string): Promise<boolean> {
    const path = await this.locate();
    if (!path) return false;
    await openCatzoidApp(path, this.gatewayLink(kind));
    return true;
  }

  /** docatz://gateways?kind= — or docatz://services?kind= for Typesense, Sonic, Sockudo (DoCatz's DevCatz Services). */
  private gatewayLink(kind: string): string {
    if (!/^[a-z]{2,20}$/.test(kind)) throw new Error('Invalid gateway');
    return `docatz://${isSvcKind(kind) ? 'services' : 'gateways'}?${new URLSearchParams({ kind })}`;
  }

  /** Download & Install from a gateway's page (Windows: the Docker gateways run in DoCatz); DoCatz opens at it. */
  installGateway(kind: string): Promise<void> {
    return this.installAt(this.gatewayLink(kind));
  }

  /** Downloads the latest DoCatz release, installs it and opens the link there. */
  install(siteId: string, composePath?: string | null): Promise<void> {
    return this.installAt(this.link(siteId, composePath));
  }

  private async installAt(link: string): Promise<void> {
    if (this.task && !this.task.done && !this.task.error) return;
    const steps = installSteps('DoCatz');
    const set = (p: Partial<TaskProgress>) => {
      this.task = { ...(this.task as TaskProgress), ...p };
      this.onChange();
    };
    this.task = { kind: 'install', title: 'Installing DoCatz', steps, step: 0 };
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.onChange();
    try {
      await installCatzoidApp('DoCatz', DOCATZ_REPO, link, set, signal);
      set({ step: steps.length, done: true, detail: '' });
      void this.locate();
    } catch (e) {
      const cancelled = signal.aborted || (e as Error).name === 'AbortError';
      set({ error: cancelled ? 'Cancelled' : (e as Error).message, cancelled });
    } finally {
      this.abort = null;
      this.onChange();
    }
  }

  cancelInstall(): void {
    this.abort?.abort();
  }

  /** Hides a finished / failed install card. */
  dismiss(): void {
    if (this.task && (this.task.done || this.task.error)) {
      this.task = null;
      this.onChange();
    }
  }
}
