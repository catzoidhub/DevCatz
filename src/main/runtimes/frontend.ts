/**
 * The UI library a Laravel site's Vite builds (Laravel PHP and Laravel Rust): its assets app runs Vite either way,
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
