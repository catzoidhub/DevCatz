import { app, net } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EOL_PRODUCTS, EOL_SNAPSHOT, type EolCycle, type EolTable } from '@shared/eol';
import { store } from './store';

/**
 * Framework support dates (TODO §41). The bundled table by default — no network. With "Check framework support
 * online" on (Settings → Updates), endoflife.date's public API refreshes it at most once a week; the copy is kept in
 * the data folder and used until the next refresh. Any failure keeps what there is.
 */
const WEEK = 7 * 24 * 60 * 60 * 1000;

export class FrameworkSupport {
  private online: { at: number; table: EolTable } | null = null;
  private refreshing: Promise<void> | null = null;
  private readonly file = join(app.getPath('userData'), 'framework-support.json');

  constructor() {
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as { at: number; table: EolTable };
      if (saved?.table?.products) this.online = saved;
    } catch {
      /* none yet */
    }
  }

  /** The table to use now; starts a refresh in the background when one is due. */
  table(): EolTable {
    if (!store.settings.frameworkSupportOnline) return EOL_SNAPSHOT;
    if (!this.online || Date.now() - this.online.at > WEEK) this.refreshing ??= this.refresh().finally(() => (this.refreshing = null));
    return this.online?.table ?? EOL_SNAPSHOT;
  }

  private async refresh(): Promise<void> {
    const products: Record<string, EolCycle[]> = {};
    for (const p of new Set(Object.values(EOL_PRODUCTS))) {
      try {
        const res = await net.fetch(`https://endoflife.date/api/${p}.json`, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) continue;
        const cycles = (await res.json()) as { cycle: unknown; eol: unknown; latest?: unknown }[];
        products[p] = cycles.map((c) => [String(c.cycle), typeof c.eol === 'string' ? c.eol : Boolean(c.eol), c.latest ? String(c.latest) : null]);
      } catch {
        /* offline or refused: that product keeps the bundled data */
      }
    }
    if (!Object.keys(products).length) return;
    const table: EolTable = { fetched: new Date().toISOString().slice(0, 10), products: { ...EOL_SNAPSHOT.products, ...products } };
    this.online = { at: Date.now(), table };
    try {
      writeFileSync(this.file, JSON.stringify(this.online));
    } catch {
      /* kept in memory */
    }
  }
}
