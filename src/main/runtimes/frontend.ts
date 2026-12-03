import { join } from 'node:path';
import type { AppInfo } from '@shared/types';
import { readJson } from '../detect';

/**
 * The UI library a Laravel site's Vite builds (Laravel PHP, Laravel Rust and Laravel Go): its assets app runs Vite either way,
 * and shows "Vite · React 19.3" with the library's mark. Inertia's adapter names it first, then the library itself.
 */
export function frontendLibrary(deps: Record<string, string | undefined>): 'react' | 'vue' | 'svelte' | null {
  if (deps['@inertiajs/react']) return 'react';
  if (deps['@inertiajs/vue3']) return 'vue';
  if (deps['@inertiajs/svelte']) return 'svelte';
  if (deps.react) return 'react';
  if (deps.vue) return 'vue';
  if (deps.svelte) return 'svelte';
  return null;
}

/**
 * The front end of Laravel Rust / Laravel Go: laravel-vite-plugin's dev server (`npm run dev:vite`, else `npx vite`),
 * served on the site's own origin like a PHP Laravel's. Null without Vite in package.json.
 */
export function laravelViteAssets(root: string): (AppInfo & { command: string | null }) | null {
  const pkg = readJson<{ scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>(join(root, 'package.json'));
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  if (!pkg || !(deps.vite || deps['vite-plus'] || deps['laravel-vite-plugin'])) return null;
  const script = pkg.scripts?.['dev:vite'] ? 'dev:vite' : null;
  return {
    dir: '.',
    name: 'vite',
    framework: 'vite',
    library: frontendLibrary(deps),
    kind: 'assets',
    devScript: script ? pkg.scripts![script] : null,
    command: script ? `npm run ${script}` : 'npx vite',
    port: 5173,
    configuredPort: 5173,
    portVars: [],
    portFlag: true,
    managedPort: false,
    prisma: false,
    domain: '',
  };
}
