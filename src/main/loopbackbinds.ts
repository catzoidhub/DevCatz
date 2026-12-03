import { readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join, relative } from 'node:path';

const read = (file: string): string => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

/**
 * Rust / Go source that listens on 127.0.0.1 / localhost written into the code (`format!("127.0.0.1:{port}")`,
 * `http.ListenAndServe("localhost:8080", …)`): in a container nothing outside reaches it, whatever the image sets.
 * An address read from the environment with a loopback default (`env::var("HOST").unwrap_or(…)`, `os.Getenv`) is fine:
 * the image passes 0.0.0.0. Both Rust demos bound 127.0.0.1 this way (2026-12-03). Returns `file:line` per hit.
 */
export function loopbackBinds(dir: string, lang: 'rust' | 'go'): string[] {
  const ext = lang === 'rust' ? '.rs' : '.go';
  const skip = new Set(['target', 'vendor', 'node_modules', '.git', 'tests', 'testdata', 'examples', 'benches']);
  const hits: string[] = [];
  const LOOP = /"(?:127\.0\.0\.1|localhost)(?::[^"]*)?"|\[127,\s*0,\s*0,\s*1\]|Ipv4Addr::LOCALHOST/;
  const FROM_ENV = /env::var|std::env|Getenv|LookupEnv|unwrap_or|viper|config\./i;
  const LISTEN = lang === 'rust' ? /\b(bind|serve|listen|SocketAddr|TcpListener)\b|format!/ : /\b(ListenAndServe(TLS)?|Listen|Run|Start|Addr)\b/;
  const walk = (d: string, depth: number) => {
    if (depth > 4 || hits.length >= 3) return;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!skip.has(e.name) && !e.name.startsWith('.')) walk(join(d, e.name), depth + 1);
      } else if (e.name.endsWith(ext) && !e.name.endsWith('_test.go')) {
        const lines = (read(join(d, e.name))).split('\n');
        lines.forEach((line, i) => {
          if (hits.length >= 3 || /^\s*\/\//.test(line) || !LOOP.test(line) || FROM_ENV.test(line)) return;
          // The address on its own line (`let addr = format!(…)`) is used by the next lines' bind / listen.
          const near = lines.slice(i, i + 4).join('\n');
          if (LISTEN.test(near)) hits.push(`${relative(dir, join(d, e.name)).split('\\').join('/')}:${i + 1}`);
        });
      }
    }
  };
  walk(dir, 0);
  return hits;
}
