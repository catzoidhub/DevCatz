import snapshot from './eol-snapshot.json';

/**
 * Framework support (TODO §41): whether the version a site uses still gets fixes, from endoflife.date's data. The
 * table ships with the app (scripts/eol-snapshot.mjs), so nothing goes over the network unless "Check framework
 * support online" is on (Settings → Updates), which refreshes it weekly. Only a quiet line in the site's Apps table;
 * a version range ("13.x") or a framework endoflife.date does not track gets nothing.
 */

/** [cycle, eol, latest]: eol is the day support ends / ended, true (ended, no date) or false (still supported). */
export type EolCycle = [string, string | boolean, string | null];
export interface EolTable {
  fetched: string;
  products: Record<string, EolCycle[]>;
}

export const EOL_SNAPSHOT = snapshot as unknown as EolTable;

/** DevCatz's framework ids → endoflife.date products (kept in step with scripts/eol-snapshot.mjs). */
export const EOL_PRODUCTS: Record<string, string> = {
  laravel: 'laravel',
  rails: 'rails',
  django: 'django',
  next: 'nextjs',
  nuxt: 'nuxt',
  'vite-vue': 'vue',
  'vite-react': 'react',
  'vite-svelte': 'svelte',
  angular: 'angular',
  nestjs: 'nestjs',
  express: 'express',
  symfony: 'symfony',
  drupal: 'drupal',
  cakephp: 'cakephp',
  wordpress: 'wordpress',
  jekyll: 'jekyll',
  electron: 'electron',
};

export interface Support {
  /** The release line the version belongs to ("12", "8.1"). */
  cycle: string;
  /** Support has ended (on `until`, or at an unknown date). */
  ended: boolean;
  /** The day it ends / ended; null when endoflife.date gives no date. */
  until: string | null;
  /** The newest release line, for "13 is current". */
  newest: string;
}

/**
 * The support of `framework` at `version` (an installed version, not a range), or null when unknown. The longest
 * cycle that prefixes the version wins ("8.1" before "8" for Rails 8.1.4).
 */
export function supportOf(table: EolTable, framework: string, version: string, today = new Date().toISOString().slice(0, 10)): Support | null {
  const product = EOL_PRODUCTS[framework];
  const cycles = product ? table.products[product] : undefined;
  if (!cycles?.length) return null;
  let hit: EolCycle | null = null;
  for (const c of cycles) if ((version === c[0] || version.startsWith(`${c[0]}.`)) && (!hit || c[0].length > hit[0].length)) hit = c;
  if (!hit) return null;
  const eol = hit[1];
  const until = typeof eol === 'string' ? eol : null;
  return { cycle: hit[0], ended: eol === true || (until !== null && until <= today), until, newest: cycles[0][0] };
}
