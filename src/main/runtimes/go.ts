import { existsSync, readdirSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import type { AppInfo, StackInfo, StackTask } from '@shared/types';
import { DEFAULT_PORTS, detectDatabase, firstExisting, readEnvFiles, readJson, readText } from '../detect';
import { detectRedis } from '../redis';
import type { RuntimeDriver } from './types';
import { laravelViteAssets } from './frontend';

/** Port variables of backing services, never the app's own listen port. */
const SERVICE_PORT = /REDIS|DB_|DATABASE|PG|POSTGRES|MYSQL|MARIA|SMTP|MAIL|S3|MINIO|RABBIT|AMQP|KAFKA|MONGO|ELASTIC|MEILI|PROXY/i;

/**
 * One Go module as an app. Dev command: `go tool air` when air is a module
 * tool (Go 1.24+ `tool` directive: hot reload without a global install),
 * `air` with an .air.toml, else `go run .` (or `go run ./cmd/<x>`). The port
 * comes from the env vars the code reads (`os.Getenv("PORT")`, `API_PORT`, …)
 * and their .env values, else a quoted literal like "8081".
 */
export function detectGoApp(dir: string, root: string, domain: string): AppInfo & { command: string | null } {
  const env = readEnvFiles(join(dir, '.env'), join(dir, '.env.local'), join(root, '.env'), join(root, '.env.local'));
  const goMod = readText(join(dir, 'go.mod')) ?? '';
  const name = goMod.match(/^module\s+(\S+)/m)?.[1] ?? basename(dir);
  const mainFile = firstExisting(dir, ['main.go', 'cmd/server/main.go', 'cmd/api/main.go', 'cmd/main.go']) ?? cmdMain(dir, basename(name));
  const src = [mainFile, firstExisting(dir, ['config.go', 'internal/config/config.go', 'config/config.go'])]
    .map((f) => (f ? readText(f) ?? '' : ''))
    .join('\n');
  // os.Getenv("PORT"), and the helpers apps wrap it in: get("API_PORT", get("PORT", "8080")), envOr("PORT", …).
  const vars = [...src.matchAll(/\b(?:os\.)?\w*(?:Getenv|LookupEnv|[Ee]nv|[Gg]et|[Ll]ookup)\w*\(\s*"([A-Z0-9_]*PORT[A-Z0-9_]*)"/g)]
    .map((m) => m[1])
    .filter((v, i, all) => !SERVICE_PORT.test(v) && all.indexOf(v) === i);
  let port: number | null = null;
  for (const v of vars) if (Number(env[v]) > 0) port = port ?? Number(env[v]);
  if (port === null) {
    const literal = src.match(/["'`](?:[\w.]*:)?(\d{4,5})["'`]/);
    port = literal ? Number(literal[1]) : DEFAULT_PORTS.go;
  }
  const library = goWebFramework(goMod);
  // Goravel keeps its address in config/http.go: APP_HOST and APP_PORT, 3000 unless they say otherwise.
  if (library === 'goravel') {
    vars.splice(0, vars.length, 'APP_PORT');
    port = Number(env.APP_PORT) || Number((readText(join(dir, 'config', 'http.go')) ?? '').match(/Env\(\s*"APP_PORT"\s*,\s*"(\d+)"/)?.[1]) || 3000;
  }
  // Laravel Go (laravel.com/go): SERVER_HOST / SERVER_PORT, 127.0.0.1:8000 unless they say otherwise. Its skeleton
  // runs the server through air (package.json dev:server, `go run github.com/air-verse/air@…`): rebuilt on save.
  if (library === 'laravel-go') {
    const air = readJson<{ scripts?: Record<string, string> }>(join(dir, 'package.json'))?.scripts?.['dev:server'];
    const command = air && /^go run github\.com\/(air-verse|cosmtrek)\/air@\S+$/.test(air.trim()) ? air.trim() : 'go run .';
    port = Number(env.SERVER_PORT) || 8000;
    return { dir: relative(root, dir) || '.', name, framework: 'go', library, kind: 'web', devScript: command, port, configuredPort: port, portVars: ['SERVER_PORT'], managedPort: false, prisma: false, domain, command };
  }
  const airTool = /^\s*tool\s+github\.com\/(air-verse|cosmtrek)\/air\b/m.test(goMod) || /^tool\s*\([^)]*github\.com\/(air-verse|cosmtrek)\/air/ms.test(goMod);
  // Forward slashes on every system: on Windows relative() gives cmd\server\main.go, which missed the main.go rule and
  // ran that one file instead of the package (found by CI, 2026-11-30).
  const mainRel = mainFile ? relative(dir, mainFile).split(sep).join('/') : null;
  const runTarget = !mainRel || mainRel === 'main.go' ? '.' : `./${mainRel.replace(/\/main\.go$/, '')}`;
  // A lone main.go has no module for `go run .` to find.
  const runnable = goMod ? `go run ${runTarget}` : 'go run main.go';
  // Goravel's starter ships an .air.toml whether or not air is installed: only an air the module requires counts.
  const command = airTool ? 'go tool air' : existsSync(join(dir, '.air.toml')) && library !== 'goravel' ? 'air' : mainFile ? runnable : null;
  return {
    dir: relative(root, dir) || '.',
    name,
    framework: 'go',
    library,
    kind: 'api',
    devScript: command,
    port,
    configuredPort: port,
    portVars: vars,
    managedPort: false,
    prisma: false,
    domain,
    command,
  };
}

/** Go modules inside a JS monorepo: direct sub-folders and apps/*, services/*. */
/**
 * `cmd/<x>/main.go` named like the module, in any case (DialCatz-Den → cmd/dialcatz-den). Other programs under cmd/
 * are often tools (a CLI next to a library), so they are left for the site's own dev command.
 */
function cmdMain(dir: string, module: string): string | null {
  try {
    const pick = readdirSync(join(dir, 'cmd')).find((e) => e.toLowerCase() === module.toLowerCase() && existsSync(join(dir, 'cmd', e, 'main.go')));
    return pick ? join(dir, 'cmd', pick, 'main.go') : null;
  } catch {
    return null;
  }
}

export function findGoModules(root: string): string[] {
  const dirs: string[] = [];
  const scan = (base: string) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(base);
    } catch {
      return;
    }
    for (const e of entries.sort()) {
      if (e.startsWith('.') || e === 'node_modules' || e === 'vendor') continue;
      const d = join(base, e);
      if (existsSync(join(d, 'go.mod')) && !existsSync(join(d, 'package.json'))) dirs.push(d);
    }
  };
  scan(root);
  for (const sub of ['apps', 'services', 'backend', 'server']) scan(join(root, sub));
  return dirs;
}

/** Goravel's Artisan, run through the module itself. */
const goravelTasks = (): StackTask[] =>
  [
    { id: 'key-generate', label: 'key:generate', command: 'key:generate' },
    { id: 'migrate', label: 'migrate', command: 'migrate' },
    { id: 'migrate-rollback', label: 'migrate:rollback', command: 'migrate:rollback', danger: true },
    { id: 'seed', label: 'db:seed', command: 'db:seed' },
    { id: 'route-list', label: 'route:list', command: 'route:list' },
    { id: 'make-migration', label: 'make:migration…', command: 'make:migration {name}', needsName: true, namePlaceholder: 'create_posts_table' },
    { id: 'make-model', label: 'make:model…', command: 'make:model {name}', needsName: true, namePlaceholder: 'Post' },
    { id: 'make-controller', label: 'make:controller…', command: 'make:controller {name}', needsName: true, namePlaceholder: 'PostController' },
  ].map((t) => ({ ...t, id: `goravel-${t.id}`, tool: 'Goravel', command: `go run . artisan ${t.command}`, cwd: '.' }));

/** Laravel Go's console, run through the module itself (the `laravel` CLI may not be installed). */
const laravelGoTasks = (): StackTask[] =>
  [
    { id: 'migrate', label: 'migrate', command: 'migrate' },
    { id: 'migrate-fresh', label: 'migrate:fresh', command: 'migrate:fresh', danger: true },
    { id: 'seed', label: 'db:seed', command: 'db:seed' },
    { id: 'key-generate', label: 'key:generate', command: 'key:generate' },
    { id: 'route-list', label: 'route:list', command: 'route:list' },
    { id: 'schedule-list', label: 'schedule:list', command: 'schedule:list' },
    { id: 'make-migration', label: 'make:migration…', command: 'make:migration {name}', needsName: true, namePlaceholder: 'create_posts_table' },
  ].map((t) => ({ ...t, id: `laravel-go-${t.id}`, tool: 'Laravel', command: `go run . ${t.command}`, cwd: '.' }));

function detectGoStack(root: string, domain: string): StackInfo {
  const app = detectGoApp(root, root, domain);
  const goravel = app.library === 'goravel';
  const laravelGo = app.library === 'laravel-go';
  const keyed = goravel || laravelGo;
  const noEnv = keyed && !existsSync(join(root, '.env'));
  const noKey = keyed && !noEnv && !/^[ \t]*APP_KEY[ \t]*=[ \t]*\S/m.test(readText(join(root, '.env')) ?? '');
  const assets = laravelGo ? laravelViteAssets(root) : null;
  return {
    packageManager: null,
    detectedPackageManager: null,
    monorepo: false,
    devCommand: app.command,
    apps: assets ? [app, assets] : [app],
    database: detectDatabase(root),
    redis: detectRedis(root, []),
    prismaDir: null,
    node: null,
    runtime: 'go',
    depsMissing: false,
    ...(assets ? { jsDepsMissing: !existsSync(join(root, 'node_modules')) } : {}),
    warnings: noEnv
      ? ['No .env yet: create it on the Env tab, from .env.example with an APP_KEY.']
      : noKey
        ? [`No APP_KEY in .env yet: ${laravelGo ? 'Laravel Go' : 'Goravel'} will not start without one.`]
        : [],
    libs: [],
    ...(goravel ? { tasks: goravelTasks() } : laravelGo ? { tasks: laravelGoTasks() } : {}),
  };
}

/** A main.go with no go.mod that serves something; a script that only prints is not a site. */
const loneServer = (dir: string) => /\bnet\/http\b|\bnet\.Listen\(/.test(readText(join(dir, 'main.go')) ?? '');

/** A Go module that requires Laravel Go (go.laravel.com). */
const laravelGoModule = (dir: string) => /^\s*(?:require\s+)?go\.laravel\.com\s+v/m.test((readText(join(dir, 'go.mod')) ?? '').replace(/^module\s+\S+/m, ''));

/**
 * Laravel Go before Node: its skeleton keeps a package.json for Vite (and runs `npm run dev`), but the site is the Go
 * server. Other Go modules with a package.json stay Node projects.
 */
export const laravelGoDriver: RuntimeDriver = {
  id: 'go',
  matches: laravelGoModule,
  detect: detectGoStack,
};

export const goDriver: RuntimeDriver = {
  id: 'go',
  matches: (dir) => existsSync(join(dir, 'go.mod')) || loneServer(dir),
  detect: detectGoStack,
};

/**
 * The web framework a Go module requires (go.mod), for the site's label:
 * the first of these found. Null for net/http and anything else.
 */
const GO_WEB: [RegExp, string][] = [
  // First: Goravel requires Gin (and others) itself.
  [/github\.com\/goravel\/framework\b/, 'goravel'],
  [/(?:^|\s)go\.laravel\.com\s+v/m, 'laravel-go'],
  [/github\.com\/gin-gonic\/gin\b/, 'gin'],
  [/github\.com\/labstack\/echo\b/, 'echo'],
  [/github\.com\/gofiber\/fiber\b/, 'fiber'],
  [/github\.com\/go-chi\/chi\b/, 'chi'],
  [/github\.com\/gorilla\/mux\b/, 'gorilla'],
  [/github\.com\/(?:beego\/beego|astaxie\/beego)\b/, 'beego'],
  [/github\.com\/kataras\/iris\b/, 'iris'],
  [/github\.com\/gobuffalo\/buffalo\b/, 'buffalo'],
  [/github\.com\/cloudwego\/hertz\b/, 'hertz'],
  [/github\.com\/go-kratos\/kratos\b/, 'kratos'],
  [/github\.com\/zeromicro\/go-zero\b/, 'go-zero'],
  [/\bgofr\.dev\b/, 'gofr'],
  [/github\.com\/julienschmidt\/httprouter\b/, 'httprouter'],
];
export function goWebFramework(goMod: string): string | null {
  // Only what the module requires, not the module's own path.
  const requires = goMod.replace(/^module\s+\S+/m, '');
  return GO_WEB.find(([re]) => re.test(requires))?.[1] ?? null;
}
