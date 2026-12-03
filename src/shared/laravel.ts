/**
 * Laravel outside PHP: Laravel Rust (the `laravel-rust` crate, laravel.com/rust) and Laravel Go (`go.laravel.com`,
 * laravel.com/go). Both serve on SERVER_HOST / SERVER_PORT (127.0.0.1:8000), answer only the host in APP_URL, build
 * their front end with laravel-vite-plugin, need an APP_KEY, read the database from DATABASE_URL and run their
 * console through the app itself. The site's apps carry the library id.
 */
export type LaravelNative = 'laravel-rust' | 'laravel-go';

export const isLaravelNative = (lib: string | null | undefined): lib is LaravelNative => lib === 'laravel-rust' || lib === 'laravel-go';

export const laravelNativeName = (lib: LaravelNative) => (lib === 'laravel-go' ? 'Laravel Go' : 'Laravel Rust');

/** The app's console, without a terminal's prompts: `go run . migrate`, `cargo run --quiet -- migrate`. */
export const laravelConsole = (lib: LaravelNative, command: string) => (lib === 'laravel-go' ? `go run . ${command}` : `cargo run --quiet -- ${command}`);

/** The same, as shown to a person (Env tab hint). */
export const laravelConsoleHint = (lib: LaravelNative, command: string) => (lib === 'laravel-go' ? `go run . ${command}` : `cargo run -- ${command}`);
