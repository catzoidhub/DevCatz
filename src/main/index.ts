import { aiSettings, migrateAiToShared, setAiKey, setAiSettings } from './ai/settings';
import { checkGitUpdate, installGit, updateGit } from './gitinstall';
import { readShared, siteBase, watchShared, writeShared } from './shared';
// First: moves the MrCatz Herd data folder before store/herd read it.
import './migrate';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, Notification, screen, shell } from 'electron';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { loadShellEnv, run } from './env';
import { Herd } from './herd';
import { setStatusPageIcon } from './proxy';
import { store } from './store';
import { WEB_TOOL_IDS } from './webtools';
import type { WebToolId } from '@shared/types';
import { screenshotDataUrl } from './screenshots';
import { HerdTray } from './tray';
import { asWhere, dockerStatus, startEngine } from './docker';
import { etcDir } from './php';
import * as s3 from './s3';
import { ENGINES, STORAGE_KINDS } from './storage';
import { SearchManager } from './search';
import * as gitHosts from './githosts';
import { MIGRATION_FLAG } from './migrate';
import { Mcatzp } from './mcatzp';
import * as mcatzpSetup from './mcatzp/install';
import { MCATZP_TARGETS } from '@catzoid/mcatzp-host';
import { setGithubToken } from './github';
import { githubToken } from './githosts';
import { API_METHODS, type AppState, type HerdApi, type LogLine, type ReportKind, type S3UploadProgress, type Settings, type TaskProgress, type GwKind, type SearchKind, type StorageKind, type WaEngine, type WsKind } from '@shared/types';
import { uninstall, uninstallPlan, UNINSTALL_STEPS } from './uninstall';
import { isLinux, isMac, isWin } from './platform';
import { openAtLogin, openedAtLogin, setOpenAtLogin } from './loginitem';
import { offerAppImageInstall } from './appimage';
import { openTerminal } from './terminal';
import { chosenEditorName, customEditor, editors, isEditorPath, openInEditor, pickEditor, refreshEditors, startDetached } from './editors';
import { openWeb, refreshBrowsers, refreshEditorIcons, validBrowser } from './browsers';
import { openDialog, saveDialog } from './dialogs';
import { isSvcKind } from './svcdocker';
import { words } from '@shared/platform';

app.setName('DevCatz');
// Node's happy eyeballs gives each address of a host 250 ms: behind a slow NAT (a Linux VM, some networks) every IPv4
// attempt timed out while IPv6 was unreachable, and fetch failed with a bare AggregateError (found by DialCatz).
setDefaultAutoSelectFamilyAttemptTimeout(2500);
// Chromium's HTTP cache had no limit: 891 MB of Vite dev-server modules on this Mac (2026-11-19, every HMR reload kept
// a copy), and on Windows every download made through net.fetch (below) would be stored there too, next to DevCatz's
// own copy (found by DoCatz: 1.1 GB). 64 MB is plenty for the window's remote images and the updater.
app.commandLine.appendSwitch('disk-cache-size', String(64 * 1024 * 1024));

// A second process (a devcatz:// link on Linux / Windows, a second launch) hands its arguments to the running one through
// 'second-instance' and leaves at once: app.quit() let it reach whenReady and flash a window of its own (found by DBCatz).
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}

const RESOURCES = app.isPackaged ? process.resourcesPath : join(__dirname, '../../resources');
let herd: Herd;
let mcatzp: Mcatzp;
let mcatzpInstalling: AbortController | null = null;
/** Settings' MCatzP badge: asked once a day while the switch is on, and whenever the page or an install has news. */
const MCATZP_UPDATE_EVERY_MS = 24 * 3600_000;
async function checkMcatzpUpdate(): Promise<void> {
  const next = store.settings.mcatzp === true ? await mcatzpSetup.availableUpdate().catch(() => herd.mcatzpUpdate) : null;
  if (next === herd.mcatzpUpdate) return;
  herd.mcatzpUpdate = next;
  herd.emit('change');
}
const clientId = (id: unknown) => {
  const known = MCATZP_TARGETS.find((t) => t === id);
  if (!known) throw new Error('Unknown client');
  return known;
};
let win: BrowserWindow | null = null;
let tray: HerdTray | null = null;
let quitting = false;

/** Takes Open with → Browser from shared.json (another Catzoid app's choice) when that browser is installed here. */
function followSharedBrowser(browser: string): void {
  if (browser !== store.settings.browser && validBrowser(browser)) store.updateSettings({ browser });
}

/** Browsers, the system default and the editors' icons (Settings → Open with); true when anything changed. */
async function refreshApps(): Promise<boolean> {
  const a = await refreshBrowsers();
  const c = await refreshEditors();
  const custom = store.settings.editor && isEditorPath(store.settings.editor) ? customEditor(store.settings.editor) : null;
  const b = await refreshEditorIcons([...editors(), ...(custom ? [{ ...custom, name: custom.path }] : [])].map((e) => ({ name: e.name, path: e.path })));
  return a || b || c;
}

/**
 * After the data folder moved (migrate.ts): php.ini files carry absolute
 * paths, and the login item still points at the old app bundle.
 */
async function finishMigration(): Promise<void> {
  const flag = join(app.getPath('userData'), MIGRATION_FLAG);
  if (!existsSync(flag)) return;
  try {
    await herd.rewriteManagedFiles();
    const items = await run('osascript', ['-e', 'tell application "System Events" to get the name of every login item'], { timeout: 10_000 });
    if (items.stdout.includes('MrCatz Herd')) {
      await run('osascript', ['-e', 'tell application "System Events" to delete login item "MrCatz Herd"'], { timeout: 10_000 });
      if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true });
    }
    console.log('Finished the MrCatz Herd → DevCatz migration');
  } catch (err) {
    console.error('Migration follow-up failed:', err);
  } finally {
    rmSync(flag, { force: true });
  }
}

/** Mirrors console output of the main process into logs/main.log (kept under ~1 MB). */
function setupLogFile(): void {
  const dir = join(app.getPath('userData'), 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'main.log');
  try {
    if (statSync(file).size > 1_000_000) renameSync(file, `${file}.1`);
  } catch {
    /* no log yet */
  }
  const write = (level: string, args: unknown[]) => {
    const text = args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    try {
      appendFileSync(file, `${new Date().toISOString()} ${level} ${text}\n`);
    } catch {
      /* disk full or permissions: logging is best effort */
    }
  };
  for (const level of ['log', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      write(level, args);
    };
  }
  // Logged, and sent as an error report when crash reports are on (Catzoid #65).
  process.on('uncaughtException', (err) => {
    console.error('uncaught:', err);
    herd?.reports.error('error', 'main', err?.message ?? String(err), err?.stack);
  });
  process.on('unhandledRejection', (err) => {
    console.error('unhandled rejection:', err);
    const e = err as Error | undefined;
    herd?.reports.error('error', 'main', e?.message ?? String(err), e?.stack);
  });
}

function loginState() {
  return { launchAtLogin: openAtLogin(), packaged: app.isPackaged };
}

/** Navigation for a window that is still loading; the renderer collects it after start-up. */
let pendingNav: string | null = null;

/** Shows the window, optionally at `sites`, `settings`, `new-site` or `site:<id>`. */
/** A web tool id from the renderer (anything else is refused). */
function webToolId(v: unknown): WebToolId {
  if (typeof v === 'string' && (WEB_TOOL_IDS as string[]).includes(v)) return v as WebToolId;
  throw new Error('Unknown web tool');
}

function showWindow(target?: string): void {
  const fresh = !win || win.isDestroyed();
  if (fresh) createWindow();
  app.dock?.show();
  win!.show();
  win!.focus();
  if (!target) return;
  if (fresh || win!.webContents.isLoading()) pendingNav = target;
  else win!.webContents.send('herd:navigate', target);
}

/**
 * Windows: the minimize / maximize / close buttons sit on a neutral block in the theme's colours (on the page's own
 * background they vanished in dark mode); repainted when the theme changes.
 */
function titleBarOverlay(): { color: string; symbolColor: string; height: number } {
  // Linux (GNOME): the buttons bring their own round grey backgrounds, so no strip behind them — the page shows through.
  if (isLinux) return { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#e5e7eb' : '#1f2937', height: 40 };
  return nativeTheme.shouldUseDarkColors ? { color: '#2b2d34', symbolColor: '#e5e7eb', height: 40 } : { color: '#e7e8ec', symbolColor: '#1f2937', height: 40 };
}
if (isWin || isLinux) nativeTheme.on('updated', () => win && !win.isDestroyed() && win.setTitleBarOverlay(titleBarOverlay()));

/** The bounds the window was closed with, when they still fit on a connected display. */
function savedBounds(): { x?: number; y?: number; width: number; height: number } {
  const b = store.settings.windowBounds;
  if (!b || b.width < 860 || b.height < 520) return { width: 1120, height: 740 };
  const area = screen.getDisplayMatching(b).workArea;
  const fits = b.x >= area.x - 50 && b.y >= area.y - 50 && b.x + b.width <= area.x + area.width + 50 && b.y + b.height <= area.y + area.height + 50;
  return fits ? { x: b.x, y: b.y, width: b.width, height: b.height } : { width: b.width, height: b.height };
}

function saveBounds(w: BrowserWindow): void {
  try {
    const maximized = w.isMaximized();
    const b = maximized ? w.getNormalBounds() : w.getBounds();
    store.updateSettings({ windowBounds: { ...b, maximized } });
  } catch {
    /* already gone */
  }
}

function createWindow(): void {
  const bounds = savedBounds();
  win = new BrowserWindow({
    ...bounds,
    minWidth: 860,
    minHeight: 520,
    show: false,
    title: 'DevCatz',
    ...(isWin || isLinux
      ? {
          // Windows and Linux: the page draws its own title strip; the system buttons sit over it on the right
          // (macOS's inset traffic lights and vibrancy would leave Linux without window buttons).
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: titleBarOverlay(),
          backgroundColor: nativeTheme.shouldUseDarkColors ? '#1d1f24' : '#f6f7f9',
        }
      : {
          titleBarStyle: 'hiddenInset' as const,
          // Inside the 96 px section rail (App.vue) with room to spare on macOS 26's larger buttons.
          trafficLightPosition: { x: 18, y: 18 },
          backgroundColor: '#00000000',
          vibrancy: 'sidebar' as const,
        }),
    icon: join(RESOURCES, 'icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
    },
  });
  // Coming back to DevCatz: runtimes installed or removed meanwhile (Herd uninstalled …) show up.
  win.on('focus', () => void herd.refreshRuntimes().catch(() => undefined));
  const self = win;
  win.once('ready-to-show', () => {
    if (store.settings.windowBounds?.maximized) self.maximize();
    self.show();
  });
  // Back / forward: three-finger swipe on macOS, the mouse / keyboard browser keys on Windows.
  win.on('swipe', (_e, dir) => {
    if (dir === 'left' || dir === 'right') win?.webContents.send('herd:navigate', dir === 'right' ? 'history:back' : 'history:forward');
  });
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward' || cmd === 'browser-forward') win?.webContents.send('herd:navigate', cmd === 'browser-backward' ? 'history:back' : 'history:forward');
  });
  // Closing the window keeps the app (and dev servers) running in the menu bar / tray, and ends the renderer
  // (Catzoid #95): ~200 MB back while DevCatz only serves sites. The tray, the Dock and a devcatz:// link make a new
  // one where it was, at the section and site it showed (the renderer keeps those in localStorage).
  win.on('close', () => {
    saveBounds(self);
    if (!quitting) app.dock?.hide();
  });
  win.on('closed', () => {
    if (win === self) win = null;
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    void openWeb(url);
    return { action: 'deny' };
  });
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));
}

/** Logs of `storage:<kind>`, `db:<id>` and `ws:<kind>` live in their own process managers. */
const managerOf = (id: string) =>
  id.startsWith('storage:')
    ? herd.storage.processes
    : id.startsWith('db:')
      ? herd.dbs.processes
      : id.startsWith('ws:')
        ? herd.ws.processes
        : id.startsWith('search:')
          ? herd.search.processes
          : id.startsWith('wa:')
            ? herd.whatsapp.processes
            : id.startsWith('gw:')
              ? herd.gateways.processes
          : herd.processes;

/** Uploads in progress per storage service (Cancel aborts the current request). */
const uploads = new Map<StorageKind, AbortController>();

/** Files to upload with their keys: a dropped folder keeps its name and structure (dotfiles like .DS_Store skipped). */
function uploadList(paths: string[], prefix: string): { path: string; key: string; size: number }[] {
  const out: { path: string; key: string; size: number }[] = [];
  const walk = (abs: string, key: string) => {
    const st = statSync(abs);
    if (st.isDirectory()) {
      for (const e of readdirSync(abs)) if (!e.startsWith('.')) walk(join(abs, e), `${key}/${e}`);
    } else if (st.isFile()) out.push({ path: abs, key, size: st.size });
  };
  for (const p of paths) walk(p, prefix + basename(p));
  return out;
}

function broadcast(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** The window's state: herd's snapshot plus what only this file knows (editors, login item). */
function appState(): AppState {
  return { ...herd.snapshot(editors().map((e) => e.name), loginState()), customEditor: chosenEditorName() };
}


/**
 * Locate… for a site whose folder is gone: the folder picker, then the folder is used at once when it looks like the
 * same project; one that looks like another project is handed back so the window asks (a DevCatz dialog).
 */
async function locateMissing(id: string): Promise<{ path: string; applied: boolean; name: string } | null> {
  const site = herd.missingSites().find((m) => m.id === id);
  if (!site) throw new Error('That site is not missing');
  const r = await openDialog(win, { title: `Where is ${site.name} now?`, message: `Where is ${site.name} now? (it was ${site.path})`, properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const path = r.filePaths[0];
  const look = herd.looksLikeMissing(id, path);
  if (look.same) herd.missingLocate(id, path);
  return { path, applied: look.same, name: look.name };
}

function api(): HerdApi {
  const project = (id: string) => {
    const p = herd.find(id);
    if (!p) throw new Error('Unknown project');
    return p;
  };
  return {
    getState: async () => appState(),
    // `storage:<kind>` ids belong to the object storage services' own process manager.
    getLogs: async (id) => managerOf(id).getLogs(id),
    clearLogs: async (id) => managerOf(id).clearLogs(id),
    pickFile: async (title) => {
      const r = await openDialog(win, { title, properties: ['openFile', 'treatPackageAsDirectory'] });
      return r.canceled ? null : r.filePaths[0];
    },
    searchInstall: (kind, config) => herd.search.install(kind, config),
    searchUpdate: (kind, config) => herd.search.update(kind, config),
    searchCancelInstall: async (kind) => herd.search.cancelInstall(kind),
    searchUninstall: async (kind, deleteData, confirmHost) => {
      const c = herd.search.config(kind);
      const expected = c ? `${c.domain}.${store.settings.tld || 'localhost'}` : '';
      if (confirmHost.trim().toLowerCase() !== expected) throw new Error(`Type ${expected} to confirm`);
      await herd.search.uninstall(kind, deleteData);
    },
    searchAction: (kind, action) => herd.search.action(kind, action),
    searchOpenData: async (kind) => {
      const c = herd.search.config(kind);
      if (c) await shell.openPath(c.dataDir);
    },
    searchIndexes: (kind) => herd.search.indexes(kind),
    searchCreateIndex: (kind, name, schema) => herd.search.createIndex(kind, name, schema),
    searchDeleteIndex: (kind, name) => herd.search.deleteIndex(kind, name),
    searchGetSettings: (kind, index) => herd.search.getSettings(kind, index),
    searchSaveSettings: (kind, index, text) => herd.search.saveSettings(kind, index, text),
    searchQuery: (kind, query) => herd.search.search(kind, query),
    searchUpsert: (kind, index, text) => herd.search.upsert(kind, index, SearchManager.parseDocs(text)),
    searchImportFile: async (kind, index) => {
      const r = await openDialog(win, { title: `Import into ${index}`, properties: ['openFile'], filters: [{ name: 'JSON, NDJSON or CSV', extensions: ['json', 'ndjson', 'jsonl', 'csv'] }] });
      if (r.canceled || !r.filePaths[0]) return null;
      return herd.search.upsert(kind, index, herd.search.readDocsFile(r.filePaths[0]));
    },
    searchDeleteDoc: (kind, index, id) => herd.search.deleteDoc(kind, index, id),
    searchTasks: (kind, status, from) => herd.search.taskQueue(kind, status, from),
    searchCancelTasks: (kind, uids) => herd.search.cancelTasks(kind, uids),
    searchClearTasks: (kind) => herd.search.clearTasks(kind),
    searchBackups: async (kind) => herd.search.backups(kind),
    searchCreateBackup: (kind, type) => herd.search.createBackup(kind, type),
    searchDeleteBackup: (kind, file) => herd.search.deleteBackup(kind, file),
    searchRevealBackup: async (kind, file) => shell.showItemInFolder(herd.search.backupFile(kind, file)),
    searchRestoreBackup: (kind, file) => herd.search.restoreBackup(kind, file),
    searchExport: async (kind, index, format) => {
      const docs = await herd.search.exportDocs(kind, index);
      const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-');
      const r = await saveDialog(win, {
        title: `Export ${index} (${docs.length} documents)`,
        defaultPath: join(app.getPath('downloads'), `${index}-${stamp}.${format}`),
        filters: [format === 'json' ? { name: 'JSON', extensions: ['json'] } : { name: 'NDJSON', extensions: ['ndjson', 'jsonl'] }],
      });
      if (r.canceled || !r.filePath) return null;
      writeFileSync(r.filePath, format === 'json' ? JSON.stringify(docs, null, 2) : docs.map((d) => JSON.stringify(d)).join('\n') + '\n');
      return docs.length;
    },
    searchKeys: (kind) => herd.search.keys(kind),
    searchUpgrade: (kind) => herd.search.upgrade(kind),
    mailAction: (action) => (action === 'start' ? herd.mail.start() : action === 'stop' ? herd.mail.stop() : herd.mail.restart()),
    mailList: async (query, siteId, limit) => herd.mail.list(query, siteId, limit),
    mailGet: async (id) => herd.mail.get(id),
    mailRaw: async (id) => herd.mail.raw(id).toString('utf8'),
    mailMarkRead: async (ids, read) => herd.mail.markRead(ids, read),
    mailDelete: async (ids) => herd.mail.delete(ids),
    mailDeleteAll: async () => herd.mail.deleteAll(),
    mailSaveAttachment: async (id, attachmentId) => {
      const a = herd.mail.attachment(id, attachmentId);
      const r = await saveDialog(win, { defaultPath: join(app.getPath('downloads'), a.filename) });
      if (r.canceled || !r.filePath) return null;
      writeFileSync(r.filePath, a.data);
      return r.filePath;
    },
    mailAttachmentData: async (id, attachmentId) => {
      const a = herd.mail.attachment(id, attachmentId);
      return `data:${a.contentType};base64,${a.data.toString('base64')}`;
    },
    mailForward: (id, to) => herd.mail.forward(id, to),
    mailForwardConfig: async () => herd.mail.forwardConfig(),
    mailSetForwardConfig: async (config) => herd.mail.setForwardConfig(config),
    mailEnv: async (siteId) => herd.mail.env(siteId),
    mailSendTest: (siteId) => herd.mail.sendTest(siteId),
    mailOpenData: async () => void shell.openPath(herd.mail.openData()),
    exposeInstall: (tool) => herd.expose.install(tool),
    exposeCancelInstall: async () => herd.expose.cancelInstall(),
    exposeUninstall: (tool, confirmName) => herd.expose.uninstall(tool, confirmName),
    exposeCheckUpdates: () => herd.expose.checkUpdates(),
    exposeUpgrade: (tool) => herd.expose.upgrade(tool),
    exposeCloudflareLogin: () => herd.expose.cloudflareLogin(),
    exposeCloudflareLogout: async () => herd.expose.cloudflareLogout(),
    exposeSetAccount: async (provider, input) => herd.expose.setAccount(provider, input),
    exposeStart: (options) => herd.expose.start(options),
    exposeStop: (shareId) => herd.expose.stop(shareId),
    exposeRequests: async (shareId, limit) => herd.expose.requests(shareId, limit),
    exposeClearRequests: async (shareId) => herd.expose.clearRequests(shareId),
    exposeReplay: (shareId, requestId) => herd.expose.replay(shareId, requestId),
    waInstall: (engine, config) => herd.whatsapp.install(engine, config),
    waUpdate: (engine, config) => herd.whatsapp.update(engine, config),
    waCancelInstall: async (engine) => herd.whatsapp.cancelInstall(engine),
    waUninstall: (engine, deleteData, confirmHost) => herd.whatsapp.uninstall(engine, deleteData, confirmHost),
    waAction: (engine, action) => herd.whatsapp.action(engine, action),
    waOpenData: async (engine) => void shell.openPath(herd.whatsapp.openData(engine)),
    waCheckUpdates: () => herd.whatsapp.checkUpdates(),
    gwInstall: (kind, config) => herd.gateways.install(kind, config),
    gwUpdate: (kind, config) => herd.gateways.update(kind, config),
    gwCancelInstall: async (kind) => herd.gateways.cancelInstall(kind),
    gwUninstall: (kind, deleteData, confirmHost) => herd.gateways.uninstall(kind, deleteData, confirmHost),
    gwAction: (kind, action) => herd.gateways.action(kind, action),
    gwOpenData: async (kind) => void shell.openPath(herd.gateways.openData(kind)),
    gwCheckUpdates: () => herd.gateways.checkUpdates(),
    gwUpgrade: (kind) => herd.gateways.upgrade(kind),
    gwMove: (kind, to) => {
      const where = asWhere(to);
      if (!where) throw new Error(`Unknown engine ${String(to)}`);
      return kind === 'waha' ? herd.whatsapp.move(where) : herd.gateways.move(kind, where);
    },
    gwSetAutoStart: async (kind, on) => herd.gateways.setAutoStart(kind, on),
    gwSend: (kind, input) => herd.gateways.send(kind, input),
    gwEnv: (kind, siteId) => herd.gateways.env(kind, siteId),
    gwSms: async (limit) => herd.gateways.smsList(limit),
    gwClearSms: async () => herd.gateways.clearSms(),
    taskDismiss: async (scope, id) => {
      if (scope === 'storage') herd.storage.dismissTask(id as StorageKind);
      else if (scope === 'ws') herd.ws.dismissTask(id as WsKind);
      else if (scope === 'search') herd.search.dismissTask(id as SearchKind);
      else if (scope === 'whatsapp') herd.whatsapp.dismissTask(id as WaEngine);
      else if (scope === 'gateway') herd.gateways.dismissTask(id as GwKind);
      else herd.expose.dismissTask();
    },
    waUpgrade: (engine) => herd.whatsapp.upgrade(engine),
    waSessionStart: (engine, name) => herd.whatsapp.sessionStart(engine, name),
    waSessionQr: (engine, name) => herd.whatsapp.sessionQr(engine, name),
    waSessionLogout: (engine, name) => herd.whatsapp.sessionLogout(engine, name),
    waSessionRemove: (engine, name) => herd.whatsapp.sessionRemove(engine, name),
    waSend: (engine, input) => herd.whatsapp.send(engine, input),
    waContacts: (engine, session) => herd.whatsapp.contacts(engine, session),
    waGroups: (engine, session) => herd.whatsapp.groups(engine, session),
    waMessages: async (limit) => herd.whatsapp.list(limit),
    waClearMessages: async () => herd.whatsapp.clear(),
    waHooks: async () => herd.whatsapp.hooks(),
    waSetHook: async (hook) => herd.whatsapp.setHook(hook),
    waRemoveHook: async (hookId) => herd.whatsapp.removeHook(hookId),
    waDeliveries: async (hookId, limit) => herd.whatsapp.deliveriesOf(hookId, limit),
    waReplay: (deliveryId) => herd.whatsapp.replay(deliveryId),
    waEnv: async (engine, siteId) => herd.whatsapp.env(engine, siteId),
    gitStatus: (id) => herd.git.status(id),
    gitInstall: async () => {
      const r = await installGit();
      await herd.git.refreshVersion();
      return r;
    },
    gitUpdateCheck: (force) => checkGitUpdate(!!force),
    gitUpdate: async () => {
      const r = await updateGit();
      await herd.git.refreshVersion();
      return r;
    },
    gitInit: (id) => herd.git.init(id),
    gitDiff: (id, file, staged) => herd.git.diff(id, file, staged),
    gitStage: (id, files) => herd.git.stage(id, files),
    gitUnstage: (id, files) => herd.git.unstage(id, files),
    // Confirmed in the window (DevCatz's own dialog, renderer/confirms.ts), like the actions below.
    gitDiscard: (id, files) => herd.git.discard(id, files),
    gitCommit: (id, message, amend) => herd.git.commit(id, message, amend),
    gitSync: (id, action) => herd.git.sync(id, action),
    gitCancel: async (id) => herd.git.cancel(id),
    gitLog: (id, search, skip, ref) => herd.git.log(id, search, skip, ref),
    gitShow: (id, sha) => herd.git.show(id, sha),
    gitBranches: (id) => herd.git.branches(id),
    aiSettings: async () => aiSettings(),
    aiSetSettings: async (patch) => {
      const r = setAiSettings(patch);
      herd.emit('change');
      return r;
    },
    aiSetKey: async (provider, key) => {
      const r = await setAiKey(provider, key);
      herd.emit('change');
      return r;
    },
    aiModels: (provider) => herd.ai.client.models(provider),
    aiProbe: (provider, models) => herd.ai.client.probe(provider, models),
    aiTest: () => herd.ai.client.test(),
    aiCancel: async (token) => herd.ai.client.cancel(token),
    aiPreviewExplain: async (req) => herd.ai.previewExplain(req),
    aiExplain: (req, token) => herd.ai.explain(req, token),
    aiPreviewCommit: (req) => herd.ai.previewCommit(req),
    aiCommit: (req, token) => herd.ai.commit(req, token),
    aiPreviewDockerEdit: async (req) => herd.ai.previewDockerEdit(req),
    aiDockerEdit: (req, token) => herd.ai.dockerEdit(req, token),
    aiPreviewEnv: async (req) => herd.ai.previewEnv(req),
    aiEnv: (req, token) => herd.ai.env(req, token),
    aiPreviewSearch: (req) => herd.ai.previewSearch(req),
    aiSearch: (req, token) => herd.ai.search(req, token),
    aiPreviewWebhook: async (req) => herd.ai.previewWebhook(req),
    aiWebhook: (req, token) => herd.ai.webhook(req, token),
    aiPreviewAsk: async (req) => herd.ai.previewAsk(req),
    aiAsk: (req, token) => herd.ai.ask(req, token),
    aiRunAction: (siteId, action) => herd.ai.runAction(siteId, action),
    dockerListFiles: async (id) => herd.dockerListFiles(id),
    dockerReadFile: async (id, file) => herd.dockerReadFile(id, file),
    dockerSaveFile: async (id, file, content) => herd.dockerSaveFile(id, file, content),
    worktreeList: (id) => herd.worktreeList(id),
    worktreeCreate: (id, o) => herd.worktreeCreate(id, o),
    worktreeAdd: (id, path) => herd.worktreeAdd(id, path),
    worktreeCheck: (id) => herd.worktreeCheck(id),
    worktreeRemove: (id, force, drop) => herd.worktreeRemove(id, force, drop),
    worktreePrune: (id) => herd.worktreePrune(id),
    gitBranch: (id, action, name, from) => herd.git.branch(id, action, name, from),
    gitStashes: (id) => herd.git.stashes(id),
    gitStash: (id, action, arg) => herd.git.stash(id, action, arg),
    gitTags: (id) => herd.git.tags(id),
    gitTag: (id, action, name, message) => herd.git.tag(id, action, name, message),
    gitOperation: (id, action, onto) => herd.git.operation(id, action, onto),
    gitSquash: (id, onto, message) => herd.git.squash(id, onto, message),
    gitCherryPick: (id, sha) => herd.git.cherryPick(id, sha),
    gitRevert: (id, sha) => herd.git.revert(id, sha),
    gitReset: (id, mode, sha) => herd.git.reset(id, mode, sha),
    gitRestoreFile: (id, file, sha) => herd.git.restoreFile(id, file, sha),
    gitOpenFile: (id, file) => herd.git.openFile(id, file),
    gitIgnoreSuggestions: (id) => herd.git.ignoreSuggestions(id),
    gitIgnoreAdd: (id, lines) => herd.git.ignoreAdd(id, lines),
    gitSetIdentity: (id, name, email, global) => herd.git.setIdentity(id, name, email, global),
    gitAddRemote: (id, name, url) => herd.git.addRemote(id, name, url),
    gitPulls: (id) => herd.git.pulls(id),
    gitCreatePull: (id, title, body, base, draft) => herd.git.createPull(id, title, body, base, draft),
    gitCheckoutPull: (id, pull) => herd.git.checkoutPull(id, pull),
    gitAddAccount: async (kind, baseUrl, token, username) => {
      const a = await gitHosts.addAccount(kind, baseUrl, token, username);
      herd.emit('change');
      return a;
    },
    gitRemoveAccount: async (accountId) => {
      await gitHosts.removeAccount(accountId);
      herd.emit('change');
    },
    gitRepos: (accountId, search) => gitHosts.repos(accountId, search),
    gitSshKeys: () => gitHosts.sshKeys(),
    gitSshGenerate: (email) => gitHosts.sshGenerate(email),
    gitSshAddToAccount: (accountId, keyPath, title) => gitHosts.sshAddToAccount(accountId, keyPath, title),
    gitClone: (url, parent, name, branch, shallow) => herd.git.cloneRepo(url, parent, name, branch, shallow),
    gitCancelClone: async () => herd.git.cancelClone(),
    wsUpgrade: (kind) => herd.ws.upgrade(kind),
    storageUpgrade: (kind) => herd.storage.upgrade(kind),
    serviceSetAutoStart: async (scope, kind, on) =>
      scope === 'storage' ? herd.storage.setAutoStart(kind as StorageKind, on) : scope === 'ws' ? herd.ws.setAutoStart(kind as WsKind, on) : herd.search.setAutoStart(kind as SearchKind, on),
    servicesCheckUpdates: async () => (await Promise.all([herd.storage.checkUpdates(), herd.ws.checkUpdates(), herd.search.checkUpdates()])).flat(),
    searchCreateKey: (kind, name, actions, indexes, expiresAt) => herd.search.createKey(kind, name, actions, indexes, expiresAt),
    searchDeleteKey: (kind, id) => herd.search.deleteKey(kind, id),
    searchEnv: (kind, siteId) => herd.searchEnv(kind, siteId),
    depCommands: async (id) => herd.depCommands(id),
    depRun: (id, commandId) => herd.depRun(id, commandId),
    storageEnv: async (kind, siteId, bucket) => herd.storageEnv(kind, siteId, bucket),
    scoutCommand: (siteId, command, model) => herd.scoutCommand(siteId, command, model),
    wsInstall: (kind, config) => herd.ws.install(kind, config),
    wsUpdate: (kind, config) => herd.ws.update(kind, config),
    wsCancelInstall: async (kind) => herd.ws.cancelInstall(kind),
    wsUninstall: async (kind, deleteData, confirmHost) => {
      const c = herd.ws.config(kind);
      const expected = c ? `${c.domain}.${store.settings.tld || 'localhost'}` : '';
      if (confirmHost.trim().toLowerCase() !== expected) throw new Error(`Type ${expected} to confirm`);
      await herd.ws.uninstall(kind, deleteData);
    },
    wsAction: (kind, action) => herd.ws.action(kind, action),
    wsOpenData: async (kind) => {
      const c = herd.ws.config(kind);
      if (c) await shell.openPath(c.dataDir);
    },
    wsStats: (kind) => herd.ws.stats(kind),
    wsPublish: (kind, channel, event, data) => herd.ws.publish(kind, channel, event, data),
    wsClientAuth: async (kind, socketId, channel) => herd.ws.clientAuth(kind, socketId, channel),
    wsEnv: async (kind, siteId) => herd.wsEnv(kind, siteId),
    reverbEnv: async (siteId) => herd.reverbEnv(siteId),
    laravelBroadcast: (siteId) => herd.laravelBroadcast(siteId),
    laravelTestBroadcast: (siteId, type, channel, event, payload) => herd.laravelTestBroadcast(siteId, type, channel, event, payload),
    storageInstall: (kind, config) => herd.storage.install(kind, config),
    storageUpdate: (kind, config) => herd.storage.update(kind, config),
    storageCancelInstall: async (kind) => herd.storage.cancelInstall(kind),
    storageUninstall: async (kind, deleteData, confirmHost) => {
      const c = herd.storage.config(kind);
      if (!c) return;
      // Typed confirmation (Storage page): guards against a misclick.
      const expected = new URL(herd.storage.state().find((x) => x.kind === kind)!.urls!.api).hostname;
      if (confirmHost.trim().toLowerCase() !== expected) throw new Error(`Type ${expected} to confirm`);
      await herd.storage.uninstall(kind, deleteData);
    },
    storageAction: (kind, action) => herd.storage.action(kind, action),
    openLogsFolder: async () => {
      await shell.openPath(join(app.getPath('userData'), 'logs'));
    },
    dbEngines: () => herd.dbs.engines(),
    dbVersions: (engine) => herd.dbs.versions(engine),
    dbDefaults: (engine, version) => herd.dbs.defaults(engine, version),
    dbCreate: (input) => herd.dbs.create({ ...input }),
    dbCancelCreate: async (id) => herd.dbs.cancelCreate(id),
    dbDismiss: async (id) => herd.dbs.dismiss(id),
    dbUpdate: (id, input) => herd.dbs.update(id, { ...input }),
    dbRemove: async (id, deleteData, confirmName) => {
      const c = herd.dbs.config(id);
      if (!c) return;
      // Typed confirmation (Database page): guards against a misclick.
      if (confirmName.trim() !== c.name) throw new Error(`Type ${c.name} to confirm`);
      await herd.dbs.remove(id, deleteData);
    },
    dbAction: (id, action) => herd.dbs.action(id, action),
    dbOpenData: async (id) => {
      const c = herd.dbs.config(id);
      if (!c) return;
      const dir = herd.dbs.dataDirOf(c);
      mkdirSync(dir, { recursive: true });
      await shell.openPath(dir);
    },
    dbOpenBinaries: async (id) => {
      const c = herd.dbs.config(id);
      const b = c && herd.dbs.binaryOf(c);
      if (!b) throw new Error('The server build is not installed');
      // SQLite: show the sqlite3 binary itself rather than all of /usr.
      // Windows: SQLite is built into DevCatz (node:sqlite), nothing to show.
      if (b.source === 'system' && isWin) throw new Error('SQLite is built into DevCatz on Windows');
      if (b.source === 'system') shell.showItemInFolder('/usr/bin/sqlite3');
      else await shell.openPath(b.root);
    },
    dbDetect: () => herd.dbs.detect(),
    dbList: (id) => herd.dbs.databases(id),
    dbCreateDatabase: (id, name) => herd.dbs.createDatabase(id, name),
    dbBuildAction: async (engine, version, action) => {
      const root = await herd.dbs.buildAction(engine, version, action);
      if (root) await shell.openPath(root);
    },
    dbcatzOpen: (connId, database) => herd.dbcatz.open(connId, database),
    dbcatzInstall: (connId, database) => herd.dbcatz.install(connId, database),
    dbcatzCancelInstall: async () => herd.dbcatz.cancelInstall(),
    dbcatzDismiss: async () => herd.dbcatz.dismiss(),
    webToolInstall: async (id, opts, open) => {
      const t = webToolId(id);
      await herd.webTools.install(t, { domain: String(opts?.domain ?? ''), port: Number(opts?.port), runtime: typeof opts?.runtime === 'string' ? opts.runtime : null, existing: opts?.existing === true });
      if (open?.serviceId) {
        herd.dbSetOpenWith(String(open.serviceId), t);
        await openWeb(await herd.webTools.open(t, String(open.serviceId), typeof open.database === 'string' && open.database ? open.database : undefined));
      }
    },
    webToolCancel: async (id) => {
      herd.webTools.cancel(webToolId(id));
      herd.webTools.dismiss(webToolId(id));
    },
    webToolUpdate: (id) => herd.webTools.update(webToolId(id)),
    webToolUninstall: async (id) => herd.webTools.uninstall(webToolId(id)),
    webToolConfigure: (id, opts) => herd.webTools.configure(webToolId(id), { domain: String(opts?.domain ?? ''), port: Number(opts?.port), runtime: typeof opts?.runtime === 'string' ? opts.runtime : null }),
    webToolCheck: (id, opts) => herd.webTools.check(webToolId(id), { domain: String(opts?.domain ?? ''), port: Number(opts?.port) }),
    webToolOpen: async (id, serviceId, database) => {
      const t = webToolId(id);
      await openWeb(await herd.webTools.open(t, String(serviceId), typeof database === 'string' && database ? database : undefined));
    },
    webToolsCheckUpdates: () => herd.webToolsCheckUpdates(),
    webToolInspect: (id, path) => herd.webTools.inspect(webToolId(id), String(path)),
    webToolStart: (id, serviceId) => herd.webTools.start(webToolId(id), typeof serviceId === 'string' ? serviceId : undefined),
    webToolSetAutoStop: async (id, on, minutes) => herd.webTools.setAutoStop(webToolId(id), on === true, typeof minutes === 'number' ? minutes : undefined),
    webToolStop: async (id, serviceId) => herd.webTools.stopRunning(webToolId(id), typeof serviceId === 'string' ? serviceId : undefined),
    proxySave: async (input, id) => {
      if (typeof id === 'string' && id) {
        herd.remotes.update(id, input);
        return id;
      }
      return herd.remotes.add(input);
    },
    proxyRemove: async (id) => herd.remotes.remove(String(id)),
    proxyReorder: async (ids) => herd.remotes.reorder(Array.isArray(ids) ? ids.map(String) : []),
    proxySetMeta: async (id, meta) => herd.remotes.setMeta(String(id), { ...(typeof meta?.favorite === 'boolean' ? { favorite: meta.favorite } : {}), ...(typeof meta?.group === 'string' ? { group: meta.group } : {}) }),
    proxyGroupAction: async (name, action, to) => herd.remotes.groupAction(String(name), action === 'rename' ? 'rename' : 'delete', typeof to === 'string' ? to : undefined),
    proxyMenu: async (id) => {
      const p = herd.remotes.state().find((x) => x.id === id);
      if (!p) return;
      const groups = [...new Set(herd.remotes.list().map((x) => x.group).filter(Boolean))].sort();
      const nav = (t: string) => () => win?.webContents.send('herd:navigate', t);
      Menu.buildFromTemplate([
        { label: 'Open in Browser', click: () => void openWeb(p.address) },
        { label: 'Copy Address', click: () => clipboard.writeText(p.address) },
        { label: p.mode === 'proxy' ? 'Copy Target (IP and port)' : 'Copy Target Address', click: () => clipboard.writeText(p.target) },
        { type: 'separator' },
        { label: p.favorite ? 'Remove from Favorites' : 'Add to Favorites', click: () => herd.remotes.setMeta(p.id, { favorite: !p.favorite }) },
        {
          label: 'Move to Group',
          submenu: [
            ...groups.map((g) => ({ label: g, type: 'checkbox' as const, checked: g === p.group, click: () => herd.remotes.setMeta(p.id, { group: g }) })),
            ...(groups.length ? [{ type: 'separator' as const }] : []),
            { label: 'New Group…', click: nav(`proxy-new-group:${p.id}`) },
            ...(p.group ? [{ label: `Remove from “${p.group}”`, click: () => herd.remotes.setMeta(p.id, { group: '' }) }] : []),
          ],
        },
        { type: 'separator' },
        { label: 'Edit…', click: nav(`proxy-edit:${p.id}`) },
        { label: 'Remove…', click: nav(`proxy-remove:${p.id}`) },
      ]).popup({ window: win ?? undefined });
    },
    proxyGroupMenu: async (name) => {
      const nav = (t: string) => () => win?.webContents.send('herd:navigate', t);
      Menu.buildFromTemplate([
        { label: 'Rename Group…', click: nav(`proxy-rename-group:${name}`) },
        { type: 'separator' },
        { label: 'Delete Group (keeps the proxies)', click: () => herd.remotes.groupAction(String(name), 'delete') },
      ]).popup({ window: win ?? undefined });
    },
    proxyValidate: async (input, id) => herd.remotes.validate(input, typeof id === 'string' ? id : undefined),
    dbSetOpenWith: async (serviceId, tool) => {
      if (tool !== 'dbcatz') webToolId(tool);
      herd.dbSetOpenWith(String(serviceId), tool);
    },
    monitorSnapshot: () => herd.monitor.snapshot(),
    monitorLive: async (on) => herd.monitor.setLive(on),
    monitorHistory: async (range) => herd.monitor.rangeHistory(range),
    monitorExport: async (range) => {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-');
      const r = await saveDialog(win, {
        defaultPath: join(app.getPath('downloads'), `devcatz-monitor-${range}-${stamp}.csv`),
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (r.canceled || !r.filePath) return null;
      writeFileSync(r.filePath, herd.monitor.csv(range));
      return r.filePath;
    },
    storageOpenData: async (kind) => {
      const c = herd.storage.config(kind);
      if (c) await shell.openPath(c.dataDir);
    },
    s3Buckets: (kind) => herd.s3Buckets(kind),
    s3CreateBucket: (kind, bucket) => herd.s3CreateBucket(kind, bucket),
    s3DeleteBucket: (kind, bucket) => herd.s3DeleteBucket(kind, bucket),
    s3SetPublic: (kind, bucket, on) => herd.s3SetPublic(kind, bucket, on),
    s3List: (kind, bucket, prefix) => s3.list(herd.s3Target(kind), bucket, prefix),
    s3Upload: async (kind, bucket, prefix, paths) => {
      if (uploads.has(kind)) throw new Error('An upload is already running');
      const t = herd.s3Target(kind);
      if (!paths) {
        const r = await openDialog(win, { title: `Upload to ${bucket}/${prefix}`, properties: ['openFile', 'openDirectory', 'multiSelections'] });
        if (r.canceled) return 0;
        paths = r.filePaths;
      }
      const files = uploadList(paths, prefix);
      if (!files.length) return 0;
      const total = files.reduce((n, f) => n + f.size, 0);
      const ctrl = new AbortController();
      uploads.set(kind, ctrl);
      let base = 0;
      let last = 0;
      const progress = (p: Omit<S3UploadProgress, 'kind' | 'bucket' | 'count' | 'total'>, force = false) => {
        // At most ~10 updates a second.
        if (!force && Date.now() - last < 100) return;
        last = Date.now();
        broadcast('herd:upload', { kind, bucket, count: files.length, total, ...p } satisfies S3UploadProgress);
      };
      try {
        for (const [i, f] of files.entries()) {
          progress({ key: f.key, index: i + 1, sent: base }, true);
          await s3.upload(t, bucket, f.key, f.path, (n) => progress({ key: f.key, index: i + 1, sent: base + n }), ctrl.signal);
          base += f.size;
        }
        progress({ key: files.at(-1)!.key, index: files.length, sent: total, done: true }, true);
        return files.length;
      } catch (err) {
        const cancelled = ctrl.signal.aborted;
        progress({ key: '', index: 0, sent: base, done: true, cancelled, error: cancelled ? 'Upload cancelled' : (err as Error).message }, true);
        if (cancelled) return 0;
        throw err;
      } finally {
        uploads.delete(kind);
      }
    },
    s3CancelUpload: async (kind) => uploads.get(kind)?.abort(),
    s3Download: async (kind, bucket, key) => {
      const t = herd.s3Target(kind);
      const r = await saveDialog(win, { defaultPath: join(app.getPath('downloads'), basename(key)) });
      if (r.canceled || !r.filePath) return null;
      await s3.download(t, bucket, key, r.filePath);
      return r.filePath;
    },
    s3Delete: (kind, bucket, key) => s3.remove(herd.s3Target(kind), bucket, key),
    s3MkDir: (kind, bucket, prefix) => s3.mkdir(herd.s3Target(kind), bucket, prefix),
    pickFolder: async () => {
      const r = await openDialog(win, { properties: ['openDirectory', 'createDirectory'] });
      return r.canceled ? null : r.filePaths[0];
    },
    inspectFolder: async (path) => herd.inspect(path),
    linkProject: async (path, options) => {
      const p = herd.link(path, options);
      // Its Git summary now, not at the next 20 s poll.
      if (p) void herd.git.refresh(p.id);
      return p;
    },
    parkFolder: async (path, group) => herd.park(String(path), typeof group === 'string' ? group : null),
    unparkFolder: async (path) => herd.unpark(path),
    parkRestore: async (path) => herd.parkRestore(String(path)),
    missingRemove: async (id) => herd.missingRemove(String(id)),
    missingLocate: async (id) => locateMissing(String(id)),
    missingLocateApply: async (id, path, mode) => {
      if (mode === 'link') return herd.link(String(path))?.id ?? null;
      herd.missingLocate(String(id), String(path));
      return String(id);
    },
    removeProject: async (id, confirmDomain) => {
      const p = herd.siteInfo(id);
      const expected = p ? new URL(p.url).hostname : '';
      if (!expected || confirmDomain.trim().toLowerCase() !== expected) throw new Error(`Type ${expected || 'the domain'} to confirm`);
      await herd.remove(id);
    },
    updateProject: async (id, patch) => herd.update(id, patch),
    restartApp: (siteId, dir) => herd.restartApp(siteId, dir),
    envKeyGenerate: (siteId) => herd.envKeyGenerate(String(siteId)),
    siteRuntimeNeeds: (siteId) => herd.siteRuntimeNeeds(String(siteId)),
    runtimePick: (kind, spec) => herd.runtimePick(['php', 'node', 'go', 'bun'].includes(kind) ? kind : 'node', spec ? String(spec) : null),
    appUpdateCheck: () => herd.updater.check(true),
    appUpdateNotes: () => herd.updater.refreshNotes(),
    appUpdateDownload: () => herd.updater.download(),
    appUpdateCancel: async () => herd.updater.cancelDownload(),
    appUpdateRestart: () => restartForUpdate(),
    appUpdateSkip: async () => herd.updater.skip(),
    appUpdateInstallOnQuit: async (on) => herd.updater.setInstallOnQuit(Boolean(on)),
    appUpdatePrefs: async (patch) => {
      const p: Partial<Settings> = {};
      if (typeof patch.auto === 'boolean') p.appUpdateAuto = patch.auto;
      if (patch.channel === 'stable' || patch.channel === 'beta') p.appUpdateChannel = patch.channel;
      if (typeof patch.notify === 'boolean') p.appUpdateNotify = patch.notify;
      if (typeof patch.dialog === 'boolean') p.appUpdateDialog = patch.dialog;
      store.updateSettings(p);
      herd.updater.schedule();
      herd.emit('change');
    },
    reportPreview: async (kind, message, email, shots) => herd.reports.preview(reportKind(kind), String(message ?? ''), String(email ?? ''), Number(shots) || 0),
    ratingRefresh: () => herd.reviews.refresh(),
    ratingSend: (rating, text) => herd.reviews.send(Number(rating), typeof text === 'string' ? text : null),
    heardSources: () => herd.heard.sources(),
    frameworkSupport: async () => herd.frameworkSupport.table(),
    heardPreview: async (source, detail) => JSON.stringify(herd.heard.body(String(source ?? ''), typeof detail === 'string' && detail.trim() ? detail.trim() : null), null, 2),
    heardSend: (source, detail) => herd.heard.send(String(source ?? ''), typeof detail === 'string' ? detail : null),
    reportSend: (kind, message, email, shots) => herd.reports.sendFeedback(reportKind(kind), String(message ?? ''), String(email ?? ''), Array.isArray(shots) ? shots : []),
    // capturePage never answers on some Linux setups (a VM without a GPU, Wayland): the report goes without the picture.
    captureWindow: async () =>
      win && !win.isDestroyed()
        ? Promise.race([win.webContents.capturePage().then((img) => img.toPNG().toString('base64')), new Promise<string>((r) => setTimeout(() => r(''), 10_000))])
        : '',
    reportError: async (message, stack) => herd.reports.error('error', 'renderer', String(message ?? ''), stack ? String(stack) : undefined),
    setCrashReports: async (on) => herd.reports.setCrashReports(Boolean(on)),
    crashAskDismiss: async () => herd.reports.dismissAsk(),
    uninstallPlan: async () => uninstallPlan(),
    uninstall: (opts) => runUninstall({ removeData: Boolean(opts?.removeData), removeShared: Boolean(opts?.removeShared) }),
    aboutInfo: async () => ({
      version: app.getVersion(),
      arch: process.arch,
      macos: process.getSystemVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      site: siteBase(),
      dataDir: app.getPath('userData'),
    }),
    siteOpenApi: (siteId, probe) => herd.siteOpenApi(String(siteId), Boolean(probe)),
    openapiReveal: async (siteId, file) => {
      if (!herd.isSpecFile(String(siteId), String(file))) throw new Error('Not an OpenAPI file of this site');
      shell.showItemInFolder(String(file));
    },
    addOpenApi: (siteId, kind) => herd.addOpenApi(String(siteId), kind === 'nest-swagger' ? 'nest-swagger' : 'scramble'),
    openapiRemoveFile: (siteId, file) => herd.openapiRemoveFile(String(siteId), String(file)),
    openapiRemoveGenerator: (siteId) => herd.openapiRemoveGenerator(String(siteId)),
    openapiIgnore: (siteId, file) => herd.openapiIgnore(String(siteId), String(file)),
    openapiUntrack: (siteId, file) => herd.openapiUntrack(String(siteId), String(file)),
    openapiUnignore: (siteId, file) => herd.openapiUnignore(String(siteId), String(file)),
    mcatzpActivity: async () => mcatzp.activity.list(),
    mcatzpClearActivity: async () => mcatzp.activity.clear(),
    mcatzpRevoke: (name) => mcatzp.revoke(String(name)),
    mcatzpSetup: async (askSite) => {
      if (askSite !== false) void checkMcatzpUpdate();
      return mcatzpSetup.setupState(askSite !== false);
    },
    mcatzpInstall: async () => {
      if (mcatzpInstalling) throw new Error('MCatzP is being installed');
      mcatzpInstalling = new AbortController();
      const report = (p: typeof herd.mcatzpInstalling) => {
        herd.mcatzpInstalling = p;
        herd.emit('change');
      };
      let movedAside = false;
      try {
        report({ phase: 'download', received: 0, total: 0 });
        movedAside = await mcatzpSetup.install(report, mcatzpInstalling.signal);
      } catch (e) {
        // Cancel is an answer, not a failure.
        if (!mcatzpInstalling?.signal.aborted) throw e;
      } finally {
        mcatzpInstalling = null;
        report(null);
      }
      void checkMcatzpUpdate();
      return { ...(await mcatzpSetup.setupState()), movedAside };
    },
    mcatzpUninstall: async () => {
      if (mcatzpInstalling) throw new Error('MCatzP is being installed');
      // The channel closes first: assistants connected now lose it rather than a missing program.
      if (store.settings.mcatzp === true) {
        await herd.updateSettings({ mcatzp: false });
        await mcatzp.set(false);
      }
      const r = await mcatzpSetup.uninstall();
      herd.mcatzpUpdate = null;
      herd.emit('change');
      return r;
    },
    mcatzpInstallCancel: async () => mcatzpInstalling?.abort(),
    mcatzpApprovals: async () => mcatzpSetup.approvals(),
    mcatzpTargets: () => mcatzpSetup.targets(),
    mcatzpAddToClient: async (id) => {
      await mcatzpSetup.addToClient(clientId(id));
      return mcatzpSetup.targets();
    },
    mcatzpRemoveFromClient: async (id) => {
      await mcatzpSetup.removeFromClient(clientId(id));
      return mcatzpSetup.targets();
    },
    mcatzpAnswer: async (id, answer, typed) => mcatzp.answer(String(id), answer === 'once' || answer === 'session' ? answer : 'deny', typeof typed === 'string' ? typed : undefined),
    createOpenApi: (siteId, format, app) => herd.createOpenApi(String(siteId), format === 'json' ? 'json' : 'yaml', typeof app === 'string' ? app : undefined),
    dialcatzOpen: (siteId) => {
      if (!herd.find(String(siteId))) throw new Error('This site is gone');
      return herd.dialcatz.open(String(siteId));
    },
    dialcatzOpenMock: (key) => herd.dialcatzOpenMock(String(key)),
    dialcatzCreateMock: (siteId, specFile) => herd.dialcatzCreateMock(String(siteId), String(specFile)),
    mockSetDomain: async (key, name) => herd.mockSetDomain(String(key), typeof name === 'string' ? name : null),
    dialcatzInstall: (siteId) => {
      // `ws:<kind>`: opens that WebSocket server's tab once installed (WebSocket page → Open in DialCatz).
      const ws = /^ws:(\w+)$/.exec(String(siteId));
      if (ws) return herd.dialcatz.install(herd.dialcatzWsLink(ws[1] as WsKind));
      // `site-ws:<site>:own|reverb`: a site's socket server (its WebSocket tab).
      const sw = /^site-ws:([\w-]{1,64}):(own|reverb)$/.exec(String(siteId));
      if (sw) return herd.dialcatz.install(herd.dialcatzSiteWsLink(sw[1], sw[2] as 'own' | 'reverb'));
      if (!herd.find(String(siteId))) throw new Error('This site is gone');
      return herd.dialcatz.install(String(siteId));
    },
    dialcatzOpenWs: (kind) => herd.dialcatzOpenWs(String(kind) as WsKind),
    dialcatzOpenSiteWs: (siteId, which) => herd.dialcatzOpenSiteWs(String(siteId), which === 'reverb' ? 'reverb' : 'own'),
    dialcatzCancelInstall: async () => herd.dialcatz.cancelInstall(),
    dialcatzDismiss: async () => herd.dialcatz.dismiss(),
    docatzOpen: (siteId, file) => herd.docatz.open(String(siteId), herd.composePath(String(siteId), typeof file === 'string' ? file : null)),
    docatzOpenGateway: (kind) => herd.docatz.openGateway(String(kind)),
    docatzInstallGateway: (kind) => herd.docatz.installGateway(String(kind)),
    docatzInstall: (siteId, file) => herd.docatz.install(String(siteId), herd.composePath(String(siteId), typeof file === 'string' ? file : null)),
    docatzCancelInstall: async () => herd.docatz.cancelInstall(),
    docatzDismiss: async () => herd.docatz.dismiss(),
    dbImportList: (targetId, source) => herd.dbs.importList(String(targetId), source),
    dbImportOne: (targetId, source, name) => herd.dbs.importOne(String(targetId), source, String(name)),
    domainOwner: async (domain, siteId) => herd.domainOwner(String(domain), siteId ? String(siteId) : undefined),
    buildTargets: async (siteId) => herd.buildTargets(siteId),
    buildSite: (siteId, target) => herd.buildSite(siteId, String(target)),
    gitignoreRead: (siteId) => herd.gitignoreRead(siteId),
    gitignoreSave: (siteId, content) => herd.gitignoreSave(siteId, String(content)),
    setAppSubdomain: (siteId, dir, sub) => herd.setAppSubdomain(siteId, String(dir), sub === null ? null : String(sub)),
    siteDeps: (siteId, fresh) => herd.siteDeps(siteId, Boolean(fresh)),
    depsReport: (fresh) => herd.depsReport(Boolean(fresh)),
    freeDeps: (siteId, paths) => herd.freeDeps(siteId, Array.isArray(paths) ? paths.map(String) : []),
    sitePortUse: (siteId, dir, port) => herd.portUse(siteId, dir, Number(port)),
    setSitePort: (siteId, dir, port, writeEnv) => herd.setAppPort(siteId, dir, Number(port), Boolean(writeEnv)),
    appPortEnv: async (siteId, dir) => herd.appPortEnv(siteId, String(dir)),
    freePortFor: (siteId, dir) => herd.freePortFor(siteId, String(dir)),
    envFiles: async (id) => herd.envFiles(id),
    envRead: async (id, path) => herd.envRead(id, path),
    envWrite: async (id, path, content, mtime) => herd.envWrite(id, path, content, mtime),
    envCreate: (id, path) => herd.envCreate(id, path),
    envMerge: async (id, path, entries, comment, apply) => herd.envMerge(id, path, { ...entries }, comment, apply),
    rescan: async () => herd.rescan(),
    refreshRuntimes: () => herd.refreshRuntimes(true),
    start: (id) => herd.start(id),
    stop: (id) => herd.stop(id),
    restart: (id) => herd.restart(id),
    // app:licenses — the third-party licences shipped inside the app (Catzoid #66), readable offline
    openUrl: async (url) => {
      if (url === 'app:licenses') await shell.openPath(app.isPackaged ? join(process.resourcesPath, 'third-party-licenses.txt') : join(app.getAppPath(), 'resources', 'third-party-licenses.txt'));
      else await openWeb(url);
    },
    openFolder: async (id) => void (await shell.openPath(project(id).path)),
    openEditor: (id) => openInEditor(project(id).path),
    siteRun: (id, command) => herd.siteRun(String(id), String(command)),
    pickEditor: async () => {
      const path = await pickEditor(win);
      if (!path) return null;
      store.updateSettings({ editor: path });
      await refreshApps();
      herd.emit('change');
      return path;
    },
    openTerminal: (id) => openTerminal(project(id).path, herd.terminalSetup(id), id),
    db: (id, action, arg) => herd.db(id, action, arg),
    updateSettings: async (patch) => {
      await herd.updateSettings(patch);
      if (patch.mcatzp !== undefined) {
        await mcatzp.set(patch.mcatzp);
        void checkMcatzpUpdate();
      }
      if (Object.keys(patch).some((k) => k.startsWith('mcatzp'))) mcatzp.scopesChanged();
      // Native parts (vibrancy, dialogs, menus) follow the chosen theme too; the other Catzoid apps follow it.
      if (patch.theme) {
        nativeTheme.themeSource = patch.theme;
        writeShared({ theme: patch.theme });
      }
    },
    trustCa: () => herd.trustCa(),
    untrustCa: () => herd.untrustCa(),
    revealCa: async () => shell.showItemInFolder(herd.certs.caPath),
    installCleanUrls: () => herd.installCleanUrls(),
    uninstallCleanUrls: () => herd.uninstallCleanUrls(),
    startPortProxy: () => herd.startPortProxy(),
    setTld: (next, dryRun) => herd.setTld(next, dryRun),
    installResolver: () => herd.installResolver(),
    uninstallResolver: () => herd.uninstallResolver(),
    restartDns: () => herd.restartDns(),
    quitApp: async () => void quit('window'),
    appMenu: async (x, y) => {
      if (win && !win.isDestroyed()) Menu.getApplicationMenu()?.popup({ window: win, x: Math.round(Number(x)), y: Math.round(Number(y)) });
    },
    startAll: async () => herd.startAll(),
    stopAll: () => herd.stopAll(),
    takePendingNav: async () => {
      const nav = pendingNav;
      pendingNav = null;
      return nav;
    },
    getScreenshot: async (id) => screenshotDataUrl(id),
    redisDetails: (id) => herd.redisInfo(id),
    redisWriteEnv: async (id, apply) => herd.redisWriteEnv(id, apply),
    installDeps: (id) => herd.installDeps(id),
    nodeRemote: (refresh) => herd.nodeRemote(refresh),
    nodeInstall: (version) => herd.withCancel('node', () => herd.nodeInstall(version)),
    // Confirmed in the window (DevCatz's own dialog).
    nodeUninstall: async (version) => herd.nodeUninstall(version),
    nodeSetDefault: async (version) => herd.nodeSetDefault(version),
    shimPathSet: async (on) => herd.shimPathSet(on),
    bunRemote: (refresh) => herd.bunRemote(refresh),
    bunInstall: (version) => herd.withCancel('bun', () => herd.bunInstall(version)),
    // Confirmed in the window (DevCatz's own dialog).
    bunUninstall: (version) => herd.bunUninstall(version),
    bunSetDefault: (version) => herd.bunSetDefault(version),
    goRemote: (refresh) => herd.goRemote(refresh),
    goInstall: (version) => herd.withCancel('go', () => herd.goInstall(version)),
    // Confirmed in the window (DevCatz's own dialog).
    goUninstall: (version) => herd.goUninstall(version),
    goSetDefault: (version) => herd.goSetDefault(version),
    rustInstall: () => herd.withCancel('rust', () => herd.rustInstall()),
    rustInstallLinker: () => herd.withCancel('rust', () => herd.rustInstallLinker()),
    rustRemote: (refresh) => herd.rustRemote(refresh),
    rustToolchainInstall: (name) => herd.withCancel('rust', () => herd.rustToolchainInstall(String(name))),
    rustToolchainUninstall: (name) => herd.rustToolchainUninstall(String(name)),
    rustSetDefault: (name) => herd.rustSetDefault(String(name)),
    rustTargetAdd: (target) => herd.rustTargetAdd(String(target)),
    rustToolInstall: (id) => herd.rustToolInstall(id),
    rustToolsCheck: () => herd.rustToolsCheck(),
    rustToolUninstall: (id) => herd.rustToolUninstall(id),
    toolsState: (runtime, refresh) => herd.toolsState(runtime === 'go' || runtime === 'python' || runtime === 'ruby' ? runtime : 'node', Boolean(refresh)),
    toolInstall: (id) => herd.toolInstall(id),
    toolUninstall: (id) => herd.toolUninstall(id),
    repairElectron: (siteId) => herd.repairElectron(String(siteId)),
    installCancel: async (key) => herd.installCancel(String(key)),
    phpRemote: (refresh) => herd.phpRemote(refresh),
    phpInstall: (version) => herd.withCancel('php', () => herd.phpInstall(version)),
    // Confirmed in the window (DevCatz's own dialog).
    phpUninstall: (version) => herd.phpUninstall(version),
    phpAddFolder: async () => {
      const r = await openDialog(win, { title: 'Choose a PHP folder', message: isWin ? 'The folder with php.exe and php-cgi.exe' : 'The folder with php and php-fpm (or its bin folder)', properties: ['openDirectory'] });
      if (r.canceled || !r.filePaths[0]) return null;
      return herd.phpAddFolder(r.filePaths[0]);
    },
    phpRemoveFolder: (version) => herd.phpRemoveFolder(String(version)),
    phpSetDefault: (version) => herd.phpSetDefault(version),
    phpGetIni: (version) => herd.phpGetIni(version),
    phpSetIni: (version, settings) => herd.phpSetIni(version, settings),
    composerInstall: () => herd.withCancel('composer', () => herd.composerInstall()),
    phpExtensions: (version) => herd.phpExtensions(version),
    phpExtInstall: (version, pkg) => herd.phpExtInstall(version, pkg),
    phpExtSetEnabled: async (version, module, on) => herd.phpExtSetEnabled(version, module, on),
    phpExtRemove: async (version, module) => herd.phpExtRemove(version, module),
    phpExtDismiss: async () => herd.phpExtDismiss(),
    phpOpenIni: (version) => openInEditor(etcDir(version), join(etcDir(version), 'php.ini')),
    goDbInfo: async (id) => herd.goDbInfo(id),
    goDbTask: (id, dir, taskId, name) => herd.goDbTask(id, dir, taskId, name),
    stackTask: (id, taskId, name) => herd.stackTask(id, taskId, name),
    uvInstall: () => herd.withCancel('python', () => herd.uvInstall()),
    pythonRemote: () => herd.pythonRemote(),
    pythonInstall: (version) => herd.withCancel('python', () => herd.pythonInstall(version)),
    pythonUninstall: (version) => herd.pythonUninstall(version),
    pythonSetDefault: (version) => herd.pythonSetDefault(version),
    rvInstall: () => herd.withCancel('ruby', () => herd.rvInstall()),
    rubyRemote: () => herd.rubyRemote(),
    rubyInstall: (version, via) => herd.withCancel('ruby', () => herd.rubyInstall(String(version), via === 'ruby-build' ? 'ruby-build' : 'rv')),
    rubyUninstall: (version) => herd.rubyUninstall(String(version)),
    rubySetDefault: (version) => herd.rubySetDefault(version ? String(version) : null),
    rubyBuildToolsInstall: () => herd.withCancel('ruby', () => herd.rubyBuildToolsInstall()),
    dockerStatus: () => dockerStatus(),
    dockerFiles: async (id) => herd.dockerFiles(id),
    dockerServices: (id, file) => herd.dockerServices(id, file),
    dockerGenerate: async (id, options) => herd.dockerGenerate(id, options),
    dockerWrite: async (id, options, paths, overwrite, edited) => herd.dockerWrite(id, options, paths, overwrite, edited ?? {}),
    dockerCompose: (id, file, action, service) => herd.dockerCompose(id, file, action, service),
    dockerDevPreview: (id, services) => herd.dockerDevPreview(id, services),
    dockerCancel: async (id) => herd.dockerCancel(String(id)),
    dockerDocatzEnv: async (id, file) => herd.dockerDocatzEnv(String(id), String(file)),
    dockerDocatzEnvReplace: async (id, file) => herd.dockerDocatzEnvReplace(String(id), String(file)),
    dockerDevWrite: (id, services, content) => herd.dockerDevWrite(id, services, content),
    dockerComposeEnv: (id, file, apply) => herd.dockerComposeEnv(id, file, apply),
    startEngine: (id) => startEngine(id),
    setFavorite: async (id, on) => herd.setFavorite(id, on),
    setSiteGroup: async (id, group) => herd.setSiteGroup(id, group),
    renameGroup: async (from, to) => herd.renameGroup(from, to),
    deleteGroup: async (name) => herd.deleteGroup(name),
    toggleGroup: async (name) => herd.toggleGroup(name),
    moveGroup: async (name, delta) => herd.moveGroup(name, delta),
    siteMenu: async (id) => {
      // A site whose folder is gone: point it at the new place, or forget it.
      const gone = herd.missingSites().find((m) => m.id === id);
      if (gone) {
        const report = (e: unknown) => dialog.showErrorBox(gone.name, (e as Error).message);
        Menu.buildFromTemplate([
          { label: `${gone.name}: its folder is gone`, enabled: false },
          { type: 'separator' },
          {
            label: 'Locate…',
            // Another project's folder: the window asks, in its own dialog.
            click: () =>
              void locateMissing(id)
                .then((r) => r && !r.applied && win?.webContents.send('herd:navigate', `locate:${JSON.stringify({ id, path: r.path, name: r.name })}`))
                .catch(report),
          },
          { label: 'Remove', click: () => { try { herd.missingRemove(id); } catch (e) { report(e); } } },
        ]).popup({ window: win ?? undefined });
        return;
      }
      const { favorites, siteGroups } = store.settings;
      const fav = favorites.includes(id);
      const current = siteGroups.find((g) => g.sites.includes(id))?.name ?? null;
      const p = herd.siteInfo(id);
      Menu.buildFromTemplate([
        { label: fav ? 'Remove from Favorites' : 'Add to Favorites', click: () => herd.setFavorite(id, !fav) },
        {
          label: 'Move to Group',
          submenu: [
            ...siteGroups.map((g) => ({ label: g.name, type: 'checkbox' as const, checked: g.name === current, click: () => herd.setSiteGroup(id, g.name) })),
            ...(siteGroups.length ? [{ type: 'separator' as const }] : []),
            { label: 'New Group…', click: () => win?.webContents.send('herd:navigate', `new-group:${id}`) },
            ...(current ? [{ label: `Remove from “${current}”`, click: () => herd.setSiteGroup(id, null) }] : []),
          ],
        },
        { type: 'separator' },
        // An Electron / Tauri app has no web address: its window is what Start opens.
        ...(p?.desktop ? [] : [{ label: 'Open in Browser', enabled: Boolean(p), click: () => p && void openWeb(p.url) }]),
        { label: 'Open Folder', enabled: Boolean(p), click: () => p && void shell.openPath(p.path) },
      ]).popup({ window: win ?? undefined });
    },
    setSiteOrder: async (order) => herd.setSiteOrder(order),
    dbSetFavorite: async (id, on) => herd.dbSetFavorite(id, on),
    dbSetGroup: async (id, group) => herd.dbSetGroup(id, group),
    dbGroupAction: async (name, action, value) => herd.dbGroupAction(name, action, value),
    dbSetOrder: async (order) => herd.dbSetOrder(order),
    dbMenu: async (id) => {
      const { dbFavorites, dbGroups } = store.settings;
      const fav = dbFavorites.includes(id);
      const current = dbGroups.find((g) => g.sites.includes(id))?.name ?? null;
      Menu.buildFromTemplate([
        { label: fav ? 'Remove from Favorites' : 'Add to Favorites', click: () => herd.dbSetFavorite(id, !fav) },
        {
          label: 'Move to Group',
          submenu: [
            ...dbGroups.map((g) => ({ label: g.name, type: 'checkbox' as const, checked: g.name === current, click: () => herd.dbSetGroup(id, g.name) })),
            ...(dbGroups.length ? [{ type: 'separator' as const }] : []),
            { label: 'New Group…', click: () => win?.webContents.send('herd:navigate', `db-new-group:${id}`) },
            ...(current ? [{ label: `Remove from “${current}”`, click: () => herd.dbSetGroup(id, null) }] : []),
          ],
        },
      ]).popup({ window: win ?? undefined });
    },
    dbGroupMenu: async (name) => {
      const groups = store.settings.dbGroups;
      const i = groups.findIndex((g) => g.name === name);
      Menu.buildFromTemplate([
        { label: 'Rename Group…', click: () => win?.webContents.send('herd:navigate', `db-rename-group:${name}`) },
        { label: 'Move Up', enabled: i > 0, click: () => herd.dbGroupAction(name, 'up') },
        { label: 'Move Down', enabled: i >= 0 && i < groups.length - 1, click: () => herd.dbGroupAction(name, 'down') },
        { type: 'separator' },
        { label: 'Delete Group (keeps the services)', click: () => herd.dbGroupAction(name, 'delete') },
      ]).popup({ window: win ?? undefined });
    },
    groupMenu: async (name) => {
      const groups = store.settings.siteGroups;
      const i = groups.findIndex((g) => g.name === name);
      Menu.buildFromTemplate([
        { label: 'Rename Group…', click: () => win?.webContents.send('herd:navigate', `rename-group:${name}`) },
        { label: 'Move Up', enabled: i > 0, click: () => herd.moveGroup(name, -1) },
        { label: 'Move Down', enabled: i >= 0 && i < groups.length - 1, click: () => herd.moveGroup(name, 1) },
        { type: 'separator' },
        { label: 'Delete Group (keeps the sites)', click: () => herd.deleteGroup(name) },
      ]).popup({ window: win ?? undefined });
    },
    checkUpdates: () => herd.checkUpdates(),
    runtimeUpdate: (runtime, from) => herd.withCancel(String(runtime), () => herd.runtimeUpdate(runtime, from)),
    restartServices: () => herd.restartServices(),
    laravelLog: async (id, lines) => herd.laravelLog(id, lines),
    herdSites: async () => herd.herdSites(),
    refreshScreenshot: (id) => herd.screenshot(id),
    setLaunchAtLogin: async (on) => {
      setOpenAtLogin(on);
      herd.emit('change');
    },
  };
}

function registerIpc(): void {
  const impl = api() as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of API_METHODS) {
    ipcMain.handle(`herd:${method}`, (_e, ...args) => impl[method](...args));
  }
}

const reportKind = (k: unknown): ReportKind => (k === 'idea' || k === 'question' ? k : 'bug');

/**
 * "Restart now" for a downloaded update (Catzoid #54): remembers the running sites (started again by the new
 * version), stops everything like a normal quit, then hands over to Squirrel, which swaps the app and relaunches it.
 * A Linux .deb is installed before anything stops (AppUpdater.installDeb), then DevCatz starts again by itself.
 */
async function restartForUpdate(): Promise<void> {
  if (herd.updater.state().status !== 'downloaded') throw new Error('The update is not downloaded yet');
  // Linux .deb: installed first (one password, waits for another package manager), so a cancel or a refusal leaves
  // every site running.
  const deb = await herd.updater.installDeb();
  store.updateSettings({ resumeSites: herd.runningSites() });
  quitting = true;
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 8000));
  await Promise.race([mcatzp.quit().catch(() => undefined), timeout]);
  await Promise.race([herd.shutdown().catch((e) => console.error('shutdown before update:', e)), timeout]);
  if (deb) {
    app.relaunch();
    app.exit(0);
  } else herd.updater.quitAndInstall();
}

/** Uninstall DevCatz (Catzoid #55): progress in state.uninstall; quits at the end. */
async function runUninstall(opts: { removeData: boolean; removeShared: boolean }): Promise<void> {
  if (herd.uninstallTask && !herd.uninstallTask.done && !herd.uninstallTask.error) return;
  const set = (p: Partial<TaskProgress>) => {
    herd.uninstallTask = { ...(herd.uninstallTask as TaskProgress), ...p };
    herd.emit('change');
  };
  herd.uninstallTask = { kind: 'uninstall', title: 'Uninstalling DevCatz', steps: UNINSTALL_STEPS, step: 0 } as TaskProgress;
  herd.emit('change');
  try {
    const notTrashed = await uninstall(opts, { stopAll: () => herd.shutdown(), untrustCa: async () => void (await herd.untrustCa()) }, set);
    console.log('uninstalled: quitting');
    quitting = true;
    const dataGone = opts.removeData && !isWin && !notTrashed.includes(app.getPath('userData'));
    setTimeout(() => {
      // macOS / Linux: Chromium writes Session Storage and Network Persistent State into a fresh data folder while it
      // exits, after the old one went to the Trash (VM, 2026-11-10). A small process removes that folder once DevCatz
      // has gone — only when the data itself is in the Trash.
      if (dataGone)
        spawn('/bin/sh', ['-c', `sleep 3; rm -rf '${app.getPath('userData').replace(/'/g, `'\\''`)}'`], { detached: true, stdio: 'ignore' }).unref();
      app.exit(0);
    }, 1500);
  } catch (e) {
    set({ error: (e as Error).message });
  }
}

async function quit(reason: string): Promise<void> {
  if (quitting) {
    console.log(`quit (${reason}) ignored: already quitting`);
    return;
  }
  quitting = true;
  console.log(`quit requested (${reason})`);
  // Linux .deb with an update downloaded: install it now when the user quits from DevCatz's own Quit (window, Ctrl+Q,
  // tray; one password). Never on 'before-quit': Electron turns a SIGTERM (logout, shutdown, pkill) into one on Linux,
  // and no one is there for the prompt (found by the DialCatz session, 2026-11-30).
  if (['window', 'menu', 'tray'].includes(reason)) await herd.updater.installOnQuitDeb();
  // Never hang on the way out: dev servers get SIGKILL after 5s inside stop(),
  // and this is the backstop for anything else (it starts after the install's password prompt).
  const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 8000));
  try {
    await Promise.race([mcatzp.quit().catch(() => undefined), timeout]);
    const result = await Promise.race([herd.shutdown().then(() => 'done' as const), timeout]);
    console.log(`shutdown ${result}`);
  } catch (err) {
    console.error('shutdown failed:', err);
  } finally {
    app.exit(0);
  }
}

/**
 * devcatz:// links (DBCatz's "Open in DevCatz", scripts):
 *   devcatz://db/<service id>   the Database page at that service
 *   devcatz://gateways/<kind>   a gateway (gowa, waha, postal, ntfy …); ?install=1 its install dialog,
 *                               ?action=start|stop|restart runs that (DoCatz's DevCatz Services group, Windows)
 *   devcatz://services/<kind>   Typesense, Sonic or Sockudo (Windows: they run in DoCatz); same options
 *   devcatz://storage/<kind>    Storage at that engine (Garage, Ceph run in DoCatz); ?action=start|stop|restart
 *   devcatz://mocks?workspace=<id>&collection=<id>  a DialCatz mock server's page (DialCatz's "Open in DevCatz")
 *   devcatz://<section>          a rail section (database, storage, …)
 */
function handleLink(raw: string): void {
  try {
    const u = new URL(raw);
    const id = u.pathname.replace(/^\/+/, '');
    if (u.hostname === 'db' && id) return showWindow(`db:${decodeURIComponent(id)}`);
    // DoCatz's DevCatz Services group: devcatz://gateways/<kind>[?install=1 | ?action=start|stop|restart].
    if (u.hostname === 'gateways') {
      const wa = herd.whatsapp.state().some((w) => w.engine === id);
      const gw = herd.gateways.state().some((g) => g.kind === id);
      if (!wa && !gw) return showWindow('whatsapp');
      const action = u.searchParams.get('action');
      if (action === 'start' || action === 'stop' || action === 'restart') {
        const done = wa ? herd.whatsapp.action(id as WaEngine, action) : herd.gateways.action(id as GwKind, action);
        void done.catch((e: Error) => console.warn(`devcatz://gateways/${id}?action=${action}:`, e.message));
        return;
      }
      return showWindow(`gateways:${id}${u.searchParams.get('install') === '1' ? ':install' : ''}`);
    }
    // DoCatz's DevCatz Services group: devcatz://services/<typesense|sonic|sockudo>[?install=1 | ?action=…].
    // Object storage that runs as containers (Garage, Ceph — DoCatz lists them under DevCatz Services):
    // devcatz://storage/<kind> opens Storage there; ?action=start|stop|restart runs that.
    if (u.hostname === 'storage') {
      if (!(STORAGE_KINDS as string[]).includes(id)) return showWindow('storage');
      const action = u.searchParams.get('action');
      if (action === 'start' || action === 'stop' || action === 'restart') {
        void herd.storage.action(id as StorageKind, action).catch((e: Error) => console.warn(`devcatz://storage/${id}?action=${action}:`, e.message));
        return;
      }
      return showWindow(`storage:${id}`);
    }
    // DialCatz's Mock server panel → Open in DevCatz: that mock's page (the list of mocks when it is not served).
    if (u.hostname === 'mocks') {
      const ws = u.searchParams.get('workspace') ?? '';
      const col = u.searchParams.get('collection') ?? '';
      const key = `${ws}/${col}`;
      if (/^[\w-]{1,64}$/.test(ws) && /^[\w-]{1,64}$/.test(col) && herd.mocks.list().some((m) => m.key === key)) return showWindow(`site:mock:${key}`);
      return showWindow('projects');
    }
    if (u.hostname === 'services') {
      if (!isSvcKind(id)) return showWindow('search');
      const action = u.searchParams.get('action');
      if (action === 'start' || action === 'stop' || action === 'restart') {
        const done = id === 'sockudo' ? herd.ws.action(id, action) : herd.search.action(id, action);
        void done.catch((e: Error) => console.warn(`devcatz://services/${id}?action=${action}:`, e.message));
        return;
      }
      return showWindow(`services:${id}${u.searchParams.get('install') === '1' ? ':install' : ''}`);
    }
    showWindow(u.hostname || undefined);
  } catch {
    showWindow();
  }
}

app.on('second-instance', (_e, argv) => {
  const link = argv.find((a) => a.startsWith('devcatz://'));
  if (link) handleLink(link);
  else showWindow();
});
app.on('open-url', (e, url) => {
  e.preventDefault();
  if (app.isReady() && herd) handleLink(url);
  else app.once('ready', () => setTimeout(() => handleLink(url), 500));
});
app.on('activate', () => showWindow());
app.on('window-all-closed', () => {
  /* stay in the menu bar */
});
app.on('before-quit', (e) => {
  if (quitting) return;
  e.preventDefault();
  void quit('before-quit');
});
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void quit(sig));

app.whenReady().then(async () => {
  setupLogFile();
  // Windows: Node's fetch tries one IPv4 address and gives up when a CDN node is unreachable from the user's network
  // (windows.php.net / downloads.php.net, 2026-10-27); Chromium's stack tries every address (IPv6 too) and uses the
  // system proxy, as the browser does. Every download / API call in the main process goes through it there.
  // cache: 'no-store' — what DevCatz downloads it keeps itself (runtimes, databases, tools); Chromium's cache only
  // doubled it on disk.
  if (isWin) globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => net.fetch(input as string, { cache: 'no-store', ...init } as never)) as typeof fetch;
  console.log(`DevCatz ${app.getVersion()} starting (packaged=${app.isPackaged})`);
  // Support Catzoid (Catzoid #94): the corner card counts its 7 days from the first run that knows about it.
  if (!store.settings.supportSince) store.updateSettings({ supportSince: Date.now() });
  // Linux AppImage run from Downloads: the install window first (it restarts DevCatz from ~/Applications).
  if (await offerAppImageInstall(RESOURCES)) return;
  await loadShellEnv();
  if (process.uptime() > 5) console.warn(`start: shell environment ready after ${process.uptime().toFixed(1)} s`);
  // Theme and AI connection are shared with the other Catzoid apps (shared.ts): theirs wins when set.
  const sharedTheme = readShared().theme;
  if (sharedTheme && sharedTheme !== store.settings.theme) store.updateSettings({ theme: sharedTheme });
  else if (!sharedTheme) writeShared({ theme: store.settings.theme });
  nativeTheme.themeSource = store.settings.theme;
  // Open with → Browser too: the shared choice wins when it names a browser installed here; DevCatz's own choice
  // goes to shared.json once, so DoCatz starts from it.
  const sharedBrowser = readShared().browser;
  if (typeof sharedBrowser === 'string') followSharedBrowser(sharedBrowser);
  else if (store.settings.browser) writeShared({ browser: store.settings.browser });
  setStatusPageIcon(join(RESOURCES, 'icon-192.png'));
  setGithubToken(githubToken);
  herd = new Herd();
  registerIpc();
  mcatzp = new Mcatzp(api(), (ask) => {
    herd.mcatzpAsk = ask;
    if (ask) showWindow();
    herd.emit('change');
  }, showWindow);
  void mcatzp.set(store.settings.mcatzp === true).catch(() => undefined);
  setTimeout(() => void checkMcatzpUpdate(), 30_000);
  setInterval(() => void checkMcatzpUpdate(), MCATZP_UPDATE_EVERY_MS);
  void migrateAiToShared()
    .then(() => herd.emit('change'))
    .catch((e) => console.warn('AI settings migration:', e.message));
  // DBCatz (or another Catzoid app) changed the theme or the AI connection: follow it.
  watchShared((sh) => {
    if (sh.theme && sh.theme !== store.settings.theme) {
      store.updateSettings({ theme: sh.theme });
      nativeTheme.themeSource = sh.theme;
    }
    if (typeof sh.browser === 'string') followSharedBrowser(sh.browser);
    herd.emit('change');
  });
  // macOS needs the standard menus for ⌘C / ⌘V and the app menu. About DevCatz opens Settings → About (Catzoid #62);
  // Check for Updates… sits right under it and reads "Update Available…" while one waits (#54); Help → Report a Bug…
  // / Send Feedback… (#65).
  let menuKey = '';
  const go = (target: string) => () => showWindow(target);
  /**
   * The app's commands, the same on every platform: the macOS menu bar, and on Windows / Linux the ☰ button at the top
   * of the rail (appMenuPopup), where there is no menu bar. Shortcuts the window already handles itself (Back, Forward,
   * Ask) are shown, not registered, so one key press does not act twice.
   */
  const commands = (): Electron.MenuItemConstructorOptions[] => {
    const update = herd.updater.pending() ? 'Update Available…' : 'Check for Updates…';
    const shown = (label: string, accelerator: string, target: string): Electron.MenuItemConstructorOptions => ({ label, accelerator, registerAccelerator: false, click: go(target) });
    const sections: [string, string][] = [
      ['Projects', 'projects'],
      ['Runtimes', 'runtimes'],
      ['Database', 'database'],
      ['Object Storage', 'storage'],
      ['WebSocket', 'websocket'],
      ['Search Engine', 'search'],
      ['Git', 'git'],
      ['Mail', 'mail'],
      ['Gateways', 'whatsapp'],
      ['Expose', 'expose'],
      ['Proxies', 'proxies'],
      ['Monitoring', 'monitoring'],
    ];
    const site: Electron.MenuItemConstructorOptions[] = [
      { label: 'Create New Site…', accelerator: 'CmdOrCtrl+N', click: go('new-site') },
      { type: 'separator' },
      { label: 'Start All Sites', click: () => herd.startAll() },
      { label: 'Stop All Sites', click: () => void herd.stopAll() },
    ];
    const goMenu: Electron.MenuItemConstructorOptions = {
      label: 'Go',
      submenu: [
        shown('Back', 'CmdOrCtrl+[', 'history:back'),
        shown('Forward', 'CmdOrCtrl+]', 'history:forward'),
        { type: 'separator' },
        ...sections.map(([label, id], i): Electron.MenuItemConstructorOptions => ({ label, ...(i < 9 ? { accelerator: `CmdOrCtrl+${i + 1}` } : {}), click: go(id) })),
        { type: 'separator' },
        shown('Ask DevCatz…', 'CmdOrCtrl+K', 'ask'),
      ],
    };
    const help: Electron.MenuItemConstructorOptions = {
      role: 'help',
      submenu: [
        { label: 'DevCatz Docs', click: () => void openWeb(`${siteBase()}/docs`) },
        { label: 'Report a Bug…', click: go('report:bug') },
        { label: 'Send Feedback…', click: go('report:idea') },
        { label: 'Support Catzoid', click: go('support') },
        ...(isWin || isLinux
          ? ([{ type: 'separator' }, { label: update, click: go('update:check') }, { label: `About ${app.name}`, click: go('settings:about') }] as Electron.MenuItemConstructorOptions[])
          : []),
      ],
    };
    if (isWin || isLinux)
      return [
        {
          label: 'File',
          submenu: [...site, { type: 'separator' }, { label: 'Settings', accelerator: 'Ctrl+,', click: go('settings') }, { type: 'separator' }, { label: 'Quit DevCatz', accelerator: 'Ctrl+Q', click: () => void quit('menu') }],
        },
        { role: 'editMenu' },
        { role: 'viewMenu' },
        goMenu,
        help,
      ];
    return [
      {
        label: app.name,
        submenu: [
          { label: `About ${app.name}`, click: go('settings:about') },
          { label: update, click: go('update:check') },
          { type: 'separator' },
          { label: 'Settings…', accelerator: 'Cmd+,', click: go('settings') },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      { label: 'File', submenu: site },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      goMenu,
      { role: 'windowMenu' },
      help,
    ];
  };
  const appMenu = () => {
    const key = String(herd.updater.pending());
    if (key === menuKey) return;
    menuKey = key;
    Menu.setApplicationMenu(Menu.buildFromTemplate(commands()));
  };
  appMenu();
  herd.on('change', appMenu);
  // Updates: the feed sends the install id / version / channel headers; a click on the notification opens What's New.
  herd.updater.onShow = () => showWindow('update:show');
  // The window in front opens the dialog by itself (Catzoid #97): no notification on top of it.
  herd.updater.inFront = () => !!win && !win.isDestroyed() && win.isVisible() && win.isFocused() && store.settings.appUpdateDialog !== false;
  herd.updater.schedule();
  herd.reports.startCrashReporter();
  herd.reviews.start();
  herd.heard.start();
  if (app.isPackaged) app.setAsDefaultProtocolClient('devcatz'); // not the dev Electron binary
  // Installed browsers and the system default (Settings → Browser), looked at again when DevCatz comes to the front.
  void refreshApps().then((changed) => changed && herd.emit('change'));
  app.on('browser-window-focus', () => void refreshApps().then((changed) => changed && herd.emit('change')));
  const link = process.argv.find((a) => a.startsWith('devcatz://'));
  if (link) handleLink(link);
  let pending: LogLine[] = [];
  let flush: NodeJS.Timeout | null = null;
  const onLog = (lines: LogLine[]) => {
    pending.push(...lines);
    flush ??= setTimeout(() => {
      broadcast('herd:logs', pending);
      pending = [];
      flush = null;
    }, 60);
  };
  herd.processes.on('log', onLog);
  herd.storage.processes.on('log', onLog);
  herd.dbs.processes.on('log', onLog);
  herd.whatsapp.processes.on('log', onLog);
  herd.gateways.processes.on('log', onLog);

  tray = new HerdTray(RESOURCES, {
    show: (target) => showWindow(target),
    startAll: () => herd.startAll(),
    stopAll: () => void herd.stopAll(),
    restartServices: () => void herd.restartServices(),
    storageAction: (kind, action) => void herd.storage.action(kind, action).catch((e) => console.error(`tray ${kind} ${action}:`, e.message)),
    dbAction: (id, action) => void herd.dbs.action(id, action).catch((e) => console.error(`tray db ${id} ${action}:`, e.message)),
    openUrl: (url) => void openWeb(url),
    exposeStop: (id) => void herd.expose.stop(id).catch((e) => console.error('tray expose stop:', e.message)),
    copy: (text) => clipboard.writeText(text),
    searchAction: (kind, action) => void herd.search.action(kind, action).catch((e) => console.error(`tray search ${kind} ${action}:`, e.message)),
    wsAction: (kind, action) => void herd.ws.action(kind, action).catch((e) => console.error(`tray ws ${kind} ${action}:`, e.message)),
    mailAction: (action) => void (action === 'start' ? herd.mail.start() : herd.mail.stop()).catch((e) => console.error(`tray mail ${action}:`, e.message)),
    gwAction: (kind, action) => void herd.gateways.action(kind, action).catch((e) => console.error(`tray gateway ${kind} ${action}:`, e.message)),
    waAction: (engine, action) => void herd.whatsapp.action(engine, action).catch((e) => console.error(`tray whatsapp ${engine} ${action}:`, e.message)),
    quit: () => void quit('tray'),
  });
  // Dev-only handle for poking the tray from a main-process inspector (`--inspect`).
  if (!app.isPackaged) (globalThis as Record<string, unknown>).__mrcatzHerd = { tray: () => tray, herd: () => herd };
  const RUNTIME_NAMES = { node: 'Node.js', bun: 'Bun', go: 'Go', php: 'PHP' } as const;
  herd.openFileHook = async (path) => {
    const note = await openInEditor(path);
    if (note) throw new Error(note);
  };
  herd.notifyHook = (title, body) => {
    if (Notification.isSupported()) new Notification({ title, body }).show();
  };
  herd.onPortProxyStopped = () => {
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: 'URLs without a port stopped answering',
      body: `Windows' IP Helper service has stopped. Sites use their :${store.settings.httpsPort} address meanwhile; click to start it again.`,
    });
    n.on('click', () => showWindow('settings:general'));
    n.show();
  };
  herd.onMail = (m) => {
    if (!store.settings.mailNotify || !Notification.isSupported()) return;
    const n = new Notification({ title: `${m.siteName ?? 'Mail'}: ${m.subject || '(no subject)'}`, body: `From ${m.from?.address ?? 'unknown'} · caught by DevCatz`, silent: true });
    n.on('click', () => showWindow('mail'));
    n.show();
  };
  void herd.mail.autoStart();
  herd.whatsapp.autoStart();
  herd.gateways.autoStart();
  gitHosts.setAccountsListener(() => herd.emit('change'));
  // DevCatz 1.0.0's own Git accounts → the shared store (once; DialCatz then sees them too).
  void gitHosts.moveLocalAccounts().catch((e: Error) => console.warn(`Git accounts: ${e.message}`));
  herd.onNewWebToolUpdates = (list) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title: list.length === 1 ? `${list[0].name} update available` : `${list.length} web tool updates available`, body: list.map((u) => `${u.name} ${u.from} → ${u.to}`).join('\n') });
    n.on('click', () => showWindow('database'));
    n.show();
  };
  herd.onNewToolUpdates = (list) => {
    if (!Notification.isSupported()) return;
    const body = list.map((u) => `${u.label} ${u.from} → ${u.to}`).join('\n');
    const n = new Notification({ title: list.length === 1 ? 'Tool update available' : `${list.length} tool updates available`, body });
    n.on('click', () => showWindow(`${list[0].page}:tools`));
    n.show();
  };
  herd.onNewUpdates = (list) => {
    if (!Notification.isSupported()) return;
    const body = list.map((u) => `${RUNTIME_NAMES[u.runtime]} ${u.from} → ${u.to}`).join('\n');
    const n = new Notification({ title: list.length === 1 ? 'Runtime update available' : `${list.length} runtime updates available`, body });
    n.on('click', () => showWindow(list[0].runtime));
    n.show();
  };
  // Monitoring: pushed to the page while it is open; a summary line in the menu bar; alerts as notifications.
  herd.monitor.onSample = (u, live) => {
    if (live) broadcast('herd:monitor', u);
    const own = u.total;
    tray?.setMonitorLine(
      store.settings.monitorMenuBar ? `Monitor · ${Math.round(own.cpu)}% CPU · ${(own.mem / 1073741824).toFixed(1)} GB for sites & services` : null,
    );
  };
  herd.monitor.notify = (title, body) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body });
    n.on('click', () => showWindow('monitoring'));
    n.show();
  };
  herd.on('change', () => {
    const state = appState();
    tray?.update(state);
    broadcast('herd:state', state);
  });

  try {
    await herd.init();
  } catch (err) {
    // Keep the UI usable; the Settings page shows proxy/certificate state.
    console.error('DevCatz failed to initialise:', err);
  }
  // Only the development build needs it (Electron's own icon otherwise): the packaged app has its .icns, and setting a
  // 1024 px PNG kept ~30 MB of decoded image in the main process (Catzoid #95).
  if (!app.isPackaged && app.dock && existsSync(join(RESOURCES, 'icon.png'))) app.dock.setIcon(join(RESOURCES, 'icon.png'));
  await finishMigration();
  herd.autoStart();
  // Started by the login item: live quietly in the menu bar, like Laravel Herd.
  if (openedAtLogin()) app.dock?.hide();
  else createWindow();
  console.log(`start: ready after ${process.uptime().toFixed(1)} s`);
});
