#!/usr/bin/env node
// Framework support dates (TODO §41), bundled so the app needs no network for them:
//   node scripts/eol-snapshot.mjs     → src/shared/eol-snapshot.json
// Source: https://endoflife.date (its public API, CC BY-SA 4.0). Run it before a release; the app also refreshes the
// table from endoflife.date itself when "Check framework support online" is on (Settings → Updates).
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Kept in step with EOL_PRODUCTS in src/shared/eol.ts (the endoflife.date products DevCatz's frameworks map to).
const products = ['laravel', 'rails', 'django', 'nextjs', 'nuxt', 'vue', 'react', 'svelte', 'angular', 'nestjs', 'express', 'symfony', 'drupal', 'cakephp', 'wordpress', 'jekyll', 'electron'];

const out = { fetched: new Date().toISOString().slice(0, 10), products: {} };
for (const p of products) {
  const res = await fetch(`https://endoflife.date/api/${p}.json`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${p}: HTTP ${res.status}`);
  const cycles = await res.json();
  // [cycle, eol] — eol is a date (support ends / ended then), true (ended, no date) or false (supported).
  out.products[p] = cycles.map((c) => [String(c.cycle), typeof c.eol === 'string' ? c.eol : Boolean(c.eol), c.latest ? String(c.latest) : null]);
}
writeFileSync(join(root, 'src/shared/eol-snapshot.json'), JSON.stringify(out) + '\n');
console.log(`eol-snapshot: ${products.length} products, fetched ${out.fetched}`);
