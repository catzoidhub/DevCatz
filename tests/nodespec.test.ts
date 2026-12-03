import { describe, expect, mock, test } from 'bun:test';
import type { InstalledNode } from '../src/shared/types';

mock.module('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '9.9.9', isPackaged: false }, shell: {}, net: {} }));
const { resolveSpec } = await import('../src/main/node');

/** engines.node / .nvmrc specs against what is installed (newest first, as listInstalled returns them). */
const inst = (...vs: string[]) => vs.map((version) => ({ version, major: Number(version.slice(1).split('.')[0]) }) as InstalledNode);
const pick = (spec: string, ...vs: string[]) => resolveSpec(spec, inst(...vs), new Map([[24, 'krypton'], [22, 'jod']]))?.version ?? null;

describe('resolveSpec', () => {
  test('|| alternatives: any one of them (what Vite asks for)', () => {
    expect(pick('^22.18.0 || ^24.11.0 || >=26.0.0', 'v26.14.0')).toBe('v26.14.0');
    expect(pick('^22.18.0 || ^24.11.0 || >=26.0.0', 'v24.12.0', 'v22.20.0')).toBe('v24.12.0');
    expect(pick('^22.18.0 || ^24.11.0 || >=26.0.0', 'v25.2.0', 'v22.10.0')).toBeNull();
  });
  test('comparators within one alternative all hold', () => {
    expect(pick('>=18 <21', 'v22.1.0', 'v20.19.0')).toBe('v20.19.0');
    expect(pick('>=20.19 <=20.19.5', 'v20.20.0', 'v20.19.2')).toBe('v20.19.2');
  });
  test('the single forms still work', () => {
    expect(pick('20', 'v22.1.0', 'v20.19.0')).toBe('v20.19.0');
    expect(pick('v20.19.0', 'v20.19.1', 'v20.19.0')).toBe('v20.19.0');
    expect(pick('20.19', 'v20.20.0', 'v20.19.4')).toBe('v20.19.4');
    expect(pick('^22', 'v24.1.0', 'v22.3.0')).toBe('v22.3.0');
    expect(pick('>=20.19', 'v26.1.0')).toBe('v26.1.0');
    expect(pick('20.x', 'v22.1.0', 'v20.5.0')).toBe('v20.5.0');
    expect(pick('lts/jod', 'v24.1.0', 'v22.3.0')).toBe('v22.3.0');
    expect(pick('node', 'v26.1.0', 'v22.3.0')).toBe('v26.1.0');
  });
});
