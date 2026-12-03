import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { loopbackBinds } = await import('../src/main/loopbackbinds');

const project = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), 'loopback-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
};

describe('loopbackBinds', () => {
  test('Rust: an address built on its own line, then bound', () => {
    const dir = project({ 'src/main.rs': 'fn main() {\n    let port = 3000;\n    let addr = format!("127.0.0.1:{port}");\n    let listener = tokio::net::TcpListener::bind(&addr).await.unwrap();\n}\n' });
    expect(loopbackBinds(dir, 'rust')).toEqual(['src/main.rs:3']);
    rmSync(dir, { recursive: true });
  });

  test('Rust: a loopback default read from the environment is fine', () => {
    const dir = project({ 'src/main.rs': 'let host = std::env::var("HOST").unwrap_or("127.0.0.1".into());\nlet listener = TcpListener::bind((host, 8080));\n' });
    expect(loopbackBinds(dir, 'rust')).toEqual([]);
    rmSync(dir, { recursive: true });
  });

  test('Go: ListenAndServe on localhost; tests and 0.0.0.0 ignored', () => {
    const dir = project({
      'main.go': 'package main\n\nfunc main() {\n\thttp.ListenAndServe("localhost:8080", nil)\n}\n',
      'server_test.go': 'package main\nvar _ = http.ListenAndServe("127.0.0.1:0", nil)\n',
      'cmd/other/main.go': 'package main\nfunc main() { http.ListenAndServe("0.0.0.0:8080", nil) }\n',
    });
    expect(loopbackBinds(dir, 'go')).toEqual(['main.go:4']);
    rmSync(dir, { recursive: true });
  });

  test('a loopback URL that is not a listen address (a client call) is not flagged', () => {
    const dir = project({ 'main.go': 'package main\n\nfunc ping() {\n\tresp, _ := http.Get("http://127.0.0.1:9000/health")\n\t_ = resp\n}\n' });
    expect(loopbackBinds(dir, 'go')).toEqual([]);
    rmSync(dir, { recursive: true });
  });
});
