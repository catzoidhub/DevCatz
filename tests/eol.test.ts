import { describe, expect, test } from 'bun:test';
import { EOL_SNAPSHOT, supportOf, type EolTable } from '../src/shared/eol';

/** Framework support (TODO §41): which release line a version is in, and whether its support has ended on a day. */
const table: EolTable = {
  fetched: '2026-11-30',
  products: {
    laravel: [['13', '2028-03-17', '13.44.1'], ['12', '2027-02-24', '12.74.0'], ['10', '2025-02-04', '10.48.29']],
    rails: [['8.1', '2027-10-10', '8.1.4.1'], ['8.0', '2026-11-07', '8.0.5.2'], ['8', true, null]],
    vue: [['3.5', false, '3.5.46'], ['2', '2023-12-31', '2.7.16']],
  },
};

describe('framework support', () => {
  test('the release line a version belongs to; the longest one wins', () => {
    expect(supportOf(table, 'laravel', '12.51.0', '2026-11-30')).toEqual({ cycle: '12', ended: false, until: '2027-02-24', newest: '13' });
    expect(supportOf(table, 'rails', '8.1.4.1', '2026-11-30')?.cycle).toBe('8.1');
    expect(supportOf(table, 'vite-vue', '3.5.13', '2026-11-30')).toMatchObject({ cycle: '3.5', ended: false, until: null });
  });

  test('ended on its day, or at an unknown date', () => {
    expect(supportOf(table, 'laravel', '10.48.29', '2026-11-30')).toMatchObject({ ended: true, until: '2025-02-04' });
    expect(supportOf(table, 'rails', '8.0.2', '2026-11-06')?.ended).toBe(false);
    expect(supportOf(table, 'rails', '8.0.2', '2026-11-07')?.ended).toBe(true);
    expect(supportOf(table, 'vite-vue', '2.7.16', '2026-11-30')?.ended).toBe(true);
  });

  test('nothing for a framework without dates or a version outside every line', () => {
    expect(supportOf(table, 'gin', '1.12.0')).toBeNull();
    expect(supportOf(table, 'laravel', '9.52.0')).toBeNull();
    expect(supportOf(table, 'laravel', '120.0.0')).toBeNull();
  });

  test('the bundled table covers every mapped framework', () => {
    for (const p of ['laravel', 'rails', 'django', 'nextjs', 'vue', 'react', 'angular', 'symfony']) expect(EOL_SNAPSHOT.products[p]?.length ?? 0).toBeGreaterThan(0);
  });
});
