import { describe, expect, test } from 'bun:test';
import { connectionEnv, type DbConnInput } from '../src/shared/dbconn';

/** The Database tab's .env lines for Laravel Rust and Laravel Go: DATABASE_URL with the scheme each one reads. */
const pg: DbConnInput = { engine: 'postgresql', host: '127.0.0.1', port: 5432, user: 'postgres', password: '', database: 'demo' };

describe('database .env formats', () => {
  test('Laravel Rust names the connection, Laravel Go only the URL', () => {
    expect(connectionEnv(pg, 'laravel-rust')).toEqual({ DB_CONNECTION: 'postgres', DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/demo' });
    expect(connectionEnv(pg, 'laravel-go')).toEqual({ DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/demo' });
    expect(connectionEnv({ ...pg, engine: 'mariadb', port: 3306, user: 'root' }, 'laravel-go')).toEqual({ DATABASE_URL: 'mariadb://root@127.0.0.1:3306/demo' });
  });
  test('Laravel Rust SQLite: forward slashes on Windows', () => {
    expect(connectionEnv({ ...pg, engine: 'sqlite', database: 'C:\\data\\app.sqlite' }, 'laravel-rust')).toEqual({ DB_CONNECTION: 'sqlite', DATABASE_URL: 'sqlite://C:/data/app.sqlite?mode=rwc' });
  });
  test('Laravel Go SQLite: an absolute path as sqlite:///, a Windows drive path as sqlite:C:/', () => {
    expect(connectionEnv({ ...pg, engine: 'sqlite', database: '/data/app.sqlite' }, 'laravel-go')).toEqual({ DATABASE_URL: 'sqlite:///data/app.sqlite' });
    expect(connectionEnv({ ...pg, engine: 'sqlite', database: 'C:\\data\\app.sqlite' }, 'laravel-go')).toEqual({ DATABASE_URL: 'sqlite:C:/data/app.sqlite' });
  });
  test('Redis is REDIS_URL for both', () => {
    expect(connectionEnv({ ...pg, engine: 'redis', port: 6379 }, 'laravel-go')).toEqual({ REDIS_URL: 'redis://127.0.0.1:6379' });
  });
});
