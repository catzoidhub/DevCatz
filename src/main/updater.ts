import { app, net, Notification } from 'electron';
import electronUpdater, { CancellationToken, type ProgressInfo, type UpdateInfo } from 'electron-updater';
import type { AppUpdateState } from '@shared/types';
import { siteBase } from './shared';
import { store } from './store';
import { words } from '@shared/platform';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runAsRootLinux, shq } from './linuxadmin';

const { autoUpdater } = electronUpdater;

/**
 * DevCatz's own updates (Catzoid family #54), with electron-updater:
 *  · the feed is `<site>/updates/devcatz/` (generic provider): the Catzoid site serves `latest-mac.yml` (or
 *    `beta-mac.yml`) from the newest GitHub release and redirects the zip to its asset, so it works while the repo is
 *    private; `<site>` is the shared site address (Catzoid/shared.json, dev.catzoid.tech for now);
 *  · nothing downloads by itself: "Update now" in What's New downloads the zip, electron-updater checks its SHA-512
 *    and Squirrel.Mac the Developer ID signature before it swaps the app, on Restart now or when DevCatz quits;
 *  · checks 30 s after launch and every 6 h (Settings → Updates), one notification per version, none after Skip;
 *  · the notes of every version in between come from `<site>/api/devcatz/releases`.
 */

const SIX_HOURS = 6 * 60 * 60 * 1000;

/** Linux: the package electron-builder built this copy as ('deb', 'rpm' …, its resources/package-type); null for an AppImage. */
function linuxPackageType(): string | null {
  if (process.platform !== 'linux' || process.env.APPIMAGE) return null;
  try {
    return readFileSync(join(process.resourcesPath, 'package-type'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** The file in the feed this copy downloads: its size is the one What's New shows. */
function ownFile(url: string): boolean {
  if (process.platform === 'darwin') return url.endsWith('.zip');
  if (process.platform === 'win32') return url.endsWith('.exe');
  return linuxPackageType() === 'deb' ? url.endsWith('.deb') : url.endsWith('.AppImage');
}

const nice = (e: unknown): string => {
  const m = (e as Error)?.message ?? String(e);
  if (/ENOTFOUND|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|ETIMEDOUT|net::ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|CONNECTION|TIMED_OUT)/.test(m)) return 'No connection to the update server. Check the network and try again.';
  if (/sha512 checksum mismatch|checksum/i.test(m)) return 'The download was damaged (its checksum did not match), so it was thrown away. Try again.';
  if (/code signature|signature/i.test(m)) return `The update is not signed by the same developer as this DevCatz, so ${words.os} refused it.`;
  if (/HttpError: 404|404/.test(m)) return 'The update server has no DevCatz release yet.';
  if (/cancel/i.test(m)) return 'Cancelled';
  return m.split('\n')[0];
};

export class AppUpdater {
  onChange: () => void = () => undefined;
  /** X-Catzoid-Install / -Version / -Channel on every feed request (Catzoid #65). */
  headers: () => Record<string, string> = () => ({});
  /** "click to see what's new" from the notification: the window opens the What's New dialog. */
  onShow: () => void = () => undefined;
  /** The window is in front and opens the update dialog by itself (Catzoid #97): the notification would only repeat it. */
  inFront: () => boolean = () => false;
  private st: AppUpdateState = {
    status: 'idle',
    current: app.getVersion(),
    version: null,
    date: null,
    size: null,
    notes: [],
    progress: null,
    lastChecked: null,
    error: null,
    feed: '',
    installOnQuit: true,
    dev: !app.isPackaged,
  };
  private cancel: CancellationToken | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;

  constructor() {
    autoUpdater.autoDownload = false;
    // A Linux .deb installs on quit through installOnQuitDeb (one password, waits for the dpkg lock), never through
    // electron-updater's dpkg -i.
    autoUpdater.autoInstallOnAppQuit = linuxPackageType() !== 'deb';
    // A development build checks too (for tests); it cannot install.
    autoUpdater.forceDevUpdateConfig = !app.isPackaged;
    autoUpdater.logger = null;
    autoUpdater.on('download-progress', (p: ProgressInfo) =>
      this.set({ status: 'downloading', progress: { percent: p.percent, transferred: p.transferred, total: p.total, bytesPerSecond: p.bytesPerSecond } }),
    );
    autoUpdater.on('update-downloaded', () => {
      this.set({ status: 'downloaded', progress: null });
      if (store.settings.appUpdateNotify && !this.inFront() && Notification.isSupported()) {
        const n = new Notification({ title: `DevCatz ${this.st.version} is ready to install`, body: 'Restart DevCatz to finish the update.' });
        n.on('click', () => this.onShow());
        n.show();
      }
    });
  }

  state(): AppUpdateState {
    return this.st;
  }

  /** Points the updater at the feed (the shared site address and channel may have changed). */
  private configure(): void {
    const feed = `${siteBase()}/updates/devcatz/`;
    const beta = store.settings.appUpdateChannel === 'beta';
    autoUpdater.setFeedURL({ provider: 'generic', url: feed, channel: beta ? 'beta' : 'latest' });
    autoUpdater.allowPrerelease = beta;
    autoUpdater.requestHeaders = this.headers();
    // Going back from Beta to Stable must not offer an older version as an "update".
    autoUpdater.allowDowngrade = false;
    this.st.feed = feed;
  }

  /** Starts the automatic checks (30 s after launch, then every 6 h) when they are on. */
  schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.interval) clearInterval(this.interval);
    this.timer = this.interval = null;
    if (!store.settings.appUpdateAuto) return;
    this.timer = setTimeout(() => void this.check(false), 30_000);
    this.interval = setInterval(() => void this.check(false), SIX_HOURS);
  }

  /** Looks for a newer version. `manual`: the user asked (no notification; "You're up to date" shows in the UI). */
  async check(manual: boolean): Promise<AppUpdateState> {
    if (this.st.status === 'checking' || this.st.status === 'downloading') return this.st;
    if (this.st.status === 'downloaded') return this.st;
    this.configure();
    this.set({ status: 'checking', error: null });
    try {
      const r = await autoUpdater.checkForUpdates();
      const info = r?.updateInfo;
      const newer = !!info && !!r?.isUpdateAvailable;
      if (!newer || !info) {
        this.set({ status: 'none', version: null, date: null, size: null, notes: [], lastChecked: Date.now() });
        return this.st;
      }
      this.set({
        status: 'available',
        version: info.version,
        date: info.releaseDate ?? null,
        size: info.files?.find((f) => ownFile(f.url))?.size ?? info.files?.[0]?.size ?? null,
        notes: await this.notesSince(info),
        lastChecked: Date.now(),
      });
      this.lastInfo = info;
      this.retryNotes();
      const s = store.settings;
      if (!manual && s.appUpdateNotify && s.appUpdateSkip !== info.version && s.appUpdateNotified !== info.version && !this.inFront() && Notification.isSupported()) {
        store.updateSettings({ appUpdateNotified: info.version });
        const n = new Notification({ title: `DevCatz ${info.version} is available`, body: "Click to see what's new." });
        n.on('click', () => this.onShow());
        n.show();
      }
    } catch (e) {
      // No Windows / Linux build released yet (latest.yml / latest-linux.yml missing): nothing newer for this copy,
      // not a failure.
      if (process.platform !== 'darwin' && /HttpError: 404|404/.test((e as Error)?.message ?? '')) this.set({ status: 'none', error: null, lastChecked: Date.now() });
      else this.set({ status: 'error', error: nice(e), lastChecked: Date.now() });
    }
    return this.st;
  }

  /**
   * Release notes of every version after the installed one (the site's API), else the feed's own notes (empty for our
   * builds). "Sometimes no notes" (user, 2026-11-18): one slow or failed request, or the site's GitHub cache not having
   * the new release yet, left What's New empty until the next check 6 h later. Now: three tries, and while the newest
   * version's notes are missing they are fetched again every 5 minutes (an hour at most) and when the dialog opens.
   */
  private async notesSince(info: UpdateInfo): Promise<AppUpdateState['notes']> {
    const newer = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true }) > 0;
    const beta = store.settings.appUpdateChannel === 'beta';
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, attempt * 3000));
      try {
        const res = await net.fetch(`${siteBase()}/api/devcatz/releases`, { headers: this.headers(), signal: AbortSignal.timeout(15_000) });
        if (!res.ok) continue;
        const list = (await res.json()) as { version: string; date: string | null; notes: string }[];
        const out = list
          .filter((r) => newer(r.version, this.st.current) && !newer(r.version, info.version) && (beta || !r.version.includes('-')))
          .map((r) => ({ version: r.version, date: r.date, notes: r.notes ?? '' }));
        if (out.length) return out;
        break; // answered, but without this release yet: the retries below pick it up
      } catch {
        /* next try */
      }
    }
    const own = Array.isArray(info.releaseNotes) ? info.releaseNotes.map((n) => n.note ?? '').join('\n\n') : (info.releaseNotes ?? '');
    return [{ version: info.version, date: info.releaseDate ?? null, notes: own }];
  }

  /** The newest version's notes are missing (see notesSince). */
  private notesMissing(): boolean {
    const v = this.st.version;
    return !!v && !this.st.notes.find((n) => n.version === v)?.notes.trim();
  }

  private notesTimer: ReturnType<typeof setInterval> | null = null;
  private lastInfo: UpdateInfo | null = null;

  /** Fetches the notes again while they are missing: every 5 minutes for an hour, and when What's New opens. */
  async refreshNotes(): Promise<void> {
    const info = this.lastInfo;
    if (!info || !this.notesMissing() || !['available', 'downloading', 'downloaded'].includes(this.st.status)) return this.stopNotes();
    const notes = await this.notesSince(info);
    if (info !== this.lastInfo) return;
    if (notes.some((n) => n.notes.trim())) this.set({ notes });
    if (!this.notesMissing()) this.stopNotes();
  }

  private retryNotes(): void {
    this.stopNotes();
    if (!this.notesMissing()) return;
    let left = 12;
    this.notesTimer = setInterval(() => {
      if (--left < 0) return this.stopNotes();
      void this.refreshNotes();
    }, 5 * 60_000);
  }

  private stopNotes(): void {
    if (this.notesTimer) clearInterval(this.notesTimer);
    this.notesTimer = null;
  }

  /** Downloads the update (the zip; SHA-512 checked); progress in the state. */
  async download(): Promise<void> {
    if (this.st.status !== 'available' && !(this.st.status === 'error' && this.st.version)) return;
    if (!app.isPackaged) {
      this.set({ status: 'error', error: 'A development build cannot install updates: use the packaged DevCatz.' });
      return;
    }
    // The install id / version / channel are for catzoid.com's update check (the .yml request) only. The download goes
    // through catzoid.com/updates/devcatz/<file>, which redirects to GitHub's release assets, and electron-updater keeps
    // these headers across that redirect: none on the download (Catzoid #90). The next check (configure) sets them again.
    autoUpdater.requestHeaders = null;
    this.cancel = new CancellationToken();
    this.set({ status: 'downloading', error: null, progress: { percent: 0, transferred: 0, total: this.st.size ?? 0, bytesPerSecond: 0 } });
    try {
      await autoUpdater.downloadUpdate(this.cancel);
    } catch (e) {
      const cancelled = this.cancel?.cancelled;
      this.set(cancelled ? { status: 'available', progress: null } : { status: 'error', error: nice(e), progress: null });
    } finally {
      this.cancel = null;
    }
  }

  cancelDownload(): void {
    this.cancel?.cancel();
  }

  /** "Skip this version": no notification or dot for it. */
  skip(): void {
    if (this.st.version) store.updateSettings({ appUpdateSkip: this.st.version });
    this.onChange();
  }

  /** Install when DevCatz quits (default) or not. */
  setInstallOnQuit(on: boolean): void {
    autoUpdater.autoInstallOnAppQuit = on && linuxPackageType() !== 'deb';
    this.set({ installOnQuit: on });
  }

  /**
   * Linux .deb: installs the downloaded package before anything stops, with one password (polkit) — apt-get waits up to
   * 3 minutes for another package manager instead of failing. electron-updater's own route runs `dpkg -i`, which fails
   * at once while Ubuntu's apt-daily / unattended-upgrades holds the lock (right after a boot), then asks for the
   * password a second time for `apt-get install -f`, and leaves DevCatz open with every site already stopped (seen in
   * the Ubuntu VM, 1.2.36 → 1.2.37, 2026-11-30). False for every other build (the caller uses quitAndInstall). Throws
   * when cancelled or refused: nothing has stopped then.
   */
  installDeb(): Promise<boolean> {
    // A second Restart click while the password dialog is open waits for the same install.
    this.debInstall ??= this.runDebInstall().finally(() => (this.debInstall = null));
    return this.debInstall;
  }
  private debInstall: Promise<boolean> | null = null;

  private async runDebInstall(): Promise<boolean> {
    if (linuxPackageType() !== 'deb') return false;
    const file = (autoUpdater as unknown as { installerPath?: string | null }).installerPath;
    if (!file) throw new Error('The downloaded update is gone: download it again.');
    const r = await runAsRootLinux(`apt-get install -y --allow-downgrades ${shq(file)}`);
    if (r.ok) {
      // Installed already: nothing more to do when DevCatz quits.
      autoUpdater.autoInstallOnAppQuit = false;
      return true;
    }
    if (r.cancelled) throw new Error('Cancelled');
    if (/Could not get lock|lock-frontend|is held by process/i.test(r.message)) {
      throw new Error('Another program is still installing software (Software Updater, automatic updates). Try again when it has finished.');
    }
    const line = r.message.split('\n').filter((l) => /^E:/.test(l)).pop() ?? r.message.split('\n').pop() ?? '';
    throw new Error(`The update could not be installed: ${line.replace(/^E:\s*/, '')}`);
  }

  /**
   * Linux .deb, "Install when DevCatz quits": called when the user quits (not on a system shutdown), installs a
   * downloaded update with the same one-password route as Restart now. Quiet on a cancel or a failure: the update stays
   * downloaded and What's New offers it again.
   */
  async installOnQuitDeb(): Promise<void> {
    if (linuxPackageType() !== 'deb' || this.st.status !== 'downloaded' || !this.st.installOnQuit) return;
    await this.installDeb().catch((e) => console.error('install on quit:', (e as Error).message));
  }

  /** Swaps the app and starts the new version (the caller has stopped everything first). */
  quitAndInstall(): void {
    // Windows: silent, or the assisted NSIS installer (oneClick: false) shows its "Who should this application be
    // installed for?" page and waits for a click (found by the DialCatz session, 2026-11-18); it reopens the app after.
    autoUpdater.quitAndInstall(process.platform === 'win32', true);
  }

  /** An update the user has not skipped: the app menu says "Update Available…" and the Settings gear has a dot. */
  pending(): boolean {
    const s = this.st;
    return (s.status === 'available' || s.status === 'downloading' || s.status === 'downloaded') && s.version !== store.settings.appUpdateSkip;
  }

  private set(p: Partial<AppUpdateState>): void {
    this.st = { ...this.st, ...p };
    this.onChange();
  }
}
