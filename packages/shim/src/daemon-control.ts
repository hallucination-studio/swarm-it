import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_STATE_FILENAME,
  DEFAULT_SQLITE_FILENAME,
  DEFAULT_SWARM_DIR_NAME,
  HealthResponseSchema,
  RunListResponseSchema,
  type CliType,
} from "@swarm-it/protocol";

export interface DaemonStateRecord {
  pid: number;
  port: number;
  url: string;
  dbPath: string;
  startedAt: string;
}

export interface EnsureDaemonOptions {
  explicitDaemon?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  autoStart?: boolean;
  preferredPort?: number;
  dbPath?: string;
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT_CANDIDATE = resolve(PACKAGE_ROOT, "../..");

export function resolveRepoRoot(): string | null {
  if (existsSync(join(REPO_ROOT_CANDIDATE, "pnpm-workspace.yaml"))) {
    return REPO_ROOT_CANDIDATE;
  }
  return null;
}

export function resolveSwarmHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SWARM_HOME?.trim()) {
    return resolve(env.SWARM_HOME.trim());
  }
  const home = env.HOME?.trim() ? resolve(env.HOME.trim()) : homedir();
  return join(home, DEFAULT_SWARM_DIR_NAME);
}

export function resolveDefaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SWARM_DB_PATH?.trim()) {
    return env.SWARM_DB_PATH.trim() === ":memory:"
      ? ":memory:"
      : resolve(env.SWARM_DB_PATH.trim());
  }
  return join(resolveSwarmHome(env), DEFAULT_SQLITE_FILENAME);
}

export function resolveDaemonStateFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSwarmHome(env), DEFAULT_DAEMON_STATE_FILENAME);
}

export function readDaemonStateFile(env: NodeJS.ProcessEnv = process.env): DaemonStateRecord | null {
  const file = resolveDaemonStateFile(env);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DaemonStateRecord>;
    if (typeof raw.port === "number" && raw.port > 0 && typeof raw.url === "string") {
      return {
        pid: typeof raw.pid === "number" ? raw.pid : 0,
        port: raw.port,
        url: raw.url.replace(/\/+$/, ""),
        dbPath: typeof raw.dbPath === "string" ? raw.dbPath : resolveDefaultDbPath(env),
        startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
      };
    }
  } catch {
    // Ignore corrupted state file.
  }
  return null;
}

export function resolveDaemonEntryPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.SWARM_DAEMON_ENTRY?.trim() && existsSync(env.SWARM_DAEMON_ENTRY.trim())) {
    return resolve(env.SWARM_DAEMON_ENTRY.trim());
  }
  const sibling = resolve(PACKAGE_ROOT, "../daemon/dist/cli.js");
  if (existsSync(sibling)) return sibling;

  const pathDirs = [
    ...(env.PATH ?? "").split(delimiter),
    join(env.HOME?.trim() || homedir(), ".local", "bin"),
  ];
  for (const dir of pathDirs) {
    if (!dir) continue;
    const bin = join(dir, "swarm-it-daemon");
    try {
      accessSync(bin, constants.X_OK);
      return bin;
    } catch {
      // Continue scanning.
    }
  }
  return null;
}

export async function probeDaemonUrl(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 800,
): Promise<{ ok: true; version: string; uptimeMs: number } | null> {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  if (!normalized) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${normalized}/api/health`, { signal: controller.signal });
    if (!res.ok) return null;
    const parsed = HealthResponseSchema.safeParse(await res.json());
    return parsed.success && parsed.data.ok ? { ...parsed.data, ok: true } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function startDetachedDaemon(options: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  port?: number;
  dbPath?: string;
} = {}): Promise<{ url: string; pid: number | null; port: number; dbPath: string }> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const entry = resolveDaemonEntryPath(env);
  if (!entry) {
    throw new Error(
      "Could not locate @swarm-it/daemon entrypoint. Run `pnpm build` in the swarm-it repository first.",
    );
  }

  const swarmHome = resolveSwarmHome(env);
  mkdirSync(swarmHome, { recursive: true });
  const dbPath = options.dbPath ?? resolveDefaultDbPath(env);
  const logPath = join(swarmHome, "daemon.log");
  const stateFile = resolveDaemonStateFile(env);

  const trySpawnOnPort = async (requestedPort: number) => {
    const logFd = openSync(logPath, "a");
    const args = [
      entry,
      "--port",
      String(requestedPort),
      "--db",
      dbPath,
      "--state-file",
      stateFile,
    ];
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...env, SWARM_HOME: swarmHome },
    });
    child.unref();

    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      const state = readDaemonStateFile(env);
      const candidateUrl =
        state && state.pid === child.pid
          ? state.url
          : requestedPort > 0
            ? `http://127.0.0.1:${requestedPort}`
            : null;
      if (candidateUrl) {
        const health = await probeDaemonUrl(candidateUrl, fetchImpl, 500);
        if (health) {
          const port = Number(new URL(candidateUrl).port);
          return { url: candidateUrl, pid: child.pid ?? null, port, dbPath };
        }
      }
      await new Promise(r => setTimeout(r, 75));
    }
    return null;
  };

  const preferred = options.port ?? DEFAULT_DAEMON_PORT;
  const first = await trySpawnOnPort(preferred);
  if (first) return first;

  if (preferred !== 0) {
    const fallback = await trySpawnOnPort(0);
    if (fallback) return fallback;
  }

  throw new Error(`Daemon failed to start cleanly. Inspect logs at ${logPath}`);
}

export async function ensureDaemonRunning(options: EnsureDaemonOptions = {}): Promise<string> {
  const {
    explicitDaemon,
    env = process.env,
    fetchImpl = fetch,
    autoStart = true,
    preferredPort = DEFAULT_DAEMON_PORT,
    dbPath,
  } = options;

  const explicit = explicitDaemon?.trim() || env.SWARM_DAEMON_URL?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }

  const state = readDaemonStateFile(env);
  if (state) {
    const health = await probeDaemonUrl(state.url, fetchImpl);
    if (health) return state.url;
  }

  const defaultUrl = `http://127.0.0.1:${preferredPort}`;
  if (await probeDaemonUrl(defaultUrl, fetchImpl)) {
    return defaultUrl;
  }

  if (!autoStart) {
    return state?.url ?? defaultUrl;
  }

  const started = await startDetachedDaemon({ env, fetchImpl, port: preferredPort, dbPath });
  return started.url;
}

export async function stopLocalDaemon(env: NodeJS.ProcessEnv = process.env): Promise<{
  stopped: boolean;
  pid: number | null;
  message: string;
}> {
  const state = readDaemonStateFile(env);
  const stateFile = resolveDaemonStateFile(env);
  if (!state || !state.pid) {
    rmSync(stateFile, { force: true });
    return { stopped: false, pid: null, message: "No managed background daemon PID recorded." };
  }

  if (!isPidAlive(state.pid)) {
    rmSync(stateFile, { force: true });
    return { stopped: false, pid: state.pid, message: `Cleaned up stale daemon state (PID ${state.pid} not running).` };
  }

  try {
    process.kill(state.pid, "SIGTERM");
  } catch {
    rmSync(stateFile, { force: true });
    return { stopped: false, pid: state.pid, message: `Daemon PID ${state.pid} already exited.` };
  }

  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    if (!isPidAlive(state.pid)) {
      rmSync(stateFile, { force: true });
      return { stopped: true, pid: state.pid, message: `Stopped background daemon (PID ${state.pid}).` };
    }
    await new Promise(r => setTimeout(r, 60));
  }

  try {
    process.kill(state.pid, "SIGKILL");
  } catch {
    // Already exited.
  }
  rmSync(stateFile, { force: true });
  return { stopped: true, pid: state.pid, message: `Force-stopped background daemon (PID ${state.pid}).` };
}

export function detectInstalledClis(env: NodeJS.ProcessEnv = process.env): Record<CliType, string | null> {
  const home = env.HOME?.trim() || homedir();
  const dirs = [
    ...(env.PATH ?? "").split(delimiter),
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const findBin = (name: string, envOverride?: string): string | null => {
    if (envOverride?.trim()) {
      try {
        accessSync(envOverride.trim(), constants.X_OK);
        return envOverride.trim();
      } catch {
        // Fall through.
      }
    }
    for (const dir of dirs) {
      if (!dir) continue;
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Continue scanning.
      }
    }
    return null;
  };

  return {
    codex: findBin("codex"),
    agy: findBin("agy"),
    dsh: findBin("dsh", env.DSH_BIN),
    pi: findBin("pi"),
    generic: "/bin/sh",
  };
}

export function resolveDesktopExecutable(): string | null {
  const repoRoot = resolveRepoRoot();
  const candidates = [
    ...(repoRoot
      ? [
          join(repoRoot, "apps/desktop/src-tauri/target/release/swarm-it-desktop"),
          join(repoRoot, "apps/desktop/src-tauri/target/debug/swarm-it-desktop"),
        ]
      : []),
    "/Applications/swarm-it.app/Contents/MacOS/swarm-it-desktop",
  ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

export const DAEMON_USAGE = `Usage: swarm-it daemon <ensure|start|stop|restart|status> [options]

Options:
  --port <port>      Listen port when starting (default: ${DEFAULT_DAEMON_PORT})
  --db <path>        SQLite database path (default: ~/.swarm-it/local.sqlite)
  --json             Output JSON
  -h, --help         Show this help message`;

export async function runDaemonCli(options: {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
} = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const [action = "status", ...rest] = args;
    if (action === "-h" || action === "--help" || action === "help") {
      stdout.write(`${DAEMON_USAGE}\n`);
      return 0;
    }

    const { values } = parseArgs({
      args: rest,
      options: {
        port: { type: "string" },
        db: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${DAEMON_USAGE}\n`);
      return 0;
    }

    const requestedPort = values.port !== undefined ? Number(values.port) : DEFAULT_DAEMON_PORT;
    const dbPath = values.db ? resolve(values.db) : undefined;

    if (action === "stop") {
      const res = await stopLocalDaemon(env);
      if (values.json) stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else stdout.write(`${res.message}\n`);
      return 0;
    }

    if (action === "restart") {
      await stopLocalDaemon(env);
      const started = await startDetachedDaemon({ env, fetchImpl, port: requestedPort, dbPath });
      if (values.json) stdout.write(`${JSON.stringify({ running: true, ...started }, null, 2)}\n`);
      else stdout.write(`Daemon restarted at ${started.url} (PID ${started.pid ?? "?"}, DB ${started.dbPath})\n`);
      return 0;
    }

    if (action === "start" || action === "ensure") {
      const url = await ensureDaemonRunning({
        env,
        fetchImpl,
        autoStart: true,
        preferredPort: requestedPort,
        dbPath,
      });
      const state = readDaemonStateFile(env);
      const health = await probeDaemonUrl(url, fetchImpl);
      const payload = {
        running: Boolean(health),
        url,
        pid: state?.pid ?? null,
        dbPath: state?.dbPath ?? dbPath ?? resolveDefaultDbPath(env),
        version: health?.version ?? null,
        uptimeMs: health?.uptimeMs ?? null,
      };
      if (values.json) stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      else stdout.write(`Daemon ready at ${payload.url} (PID ${payload.pid ?? "external"}, DB ${payload.dbPath})\n`);
      return 0;
    }

    if (action === "status") {
      const state = readDaemonStateFile(env);
      const candidateUrl = state?.url ?? `http://127.0.0.1:${requestedPort}`;
      const health = await probeDaemonUrl(candidateUrl, fetchImpl);
      let recordedRuns: number | null = null;
      if (health) {
        try {
          const runsRes = await fetchImpl(`${candidateUrl}/api/runs`);
          if (runsRes.ok) {
            recordedRuns = RunListResponseSchema.parse(await runsRes.json()).runs.length;
          }
        } catch {
          // Non-fatal.
        }
      }
      const effectiveDb = state?.dbPath ?? resolveDefaultDbPath(env);
      const dbBytes = existsSync(effectiveDb) ? statSync(effectiveDb).size : 0;
      const payload = {
        running: Boolean(health),
        url: health ? candidateUrl : null,
        pid: health ? (state?.pid ?? null) : null,
        dbPath: effectiveDb,
        dbBytes,
        recordedRuns,
        version: health?.version ?? null,
        uptimeMs: health?.uptimeMs ?? null,
      };
      if (values.json) {
        stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else if (payload.running) {
        stdout.write(
          `Daemon RUNNING at ${payload.url} (PID ${payload.pid ?? "external"}, uptime ${Math.round((payload.uptimeMs ?? 0) / 1000)}s)\n` +
            `Shared DB: ${payload.dbPath} (${Math.round(payload.dbBytes / 1024)} KB, ${payload.recordedRuns ?? "?"} recorded run(s))\n`,
        );
      } else {
        stdout.write(`Daemon STOPPED (shared DB: ${payload.dbPath})\n`);
      }
      return payload.running ? 0 : 1;
    }

    throw new Error(`Unknown daemon subcommand "${action}"`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it daemon: ${msg}\n`);
    return 1;
  }
}

export const UI_USAGE = `Usage: swarm-it ui [options]

Launches the native swarm-it Desktop app (attached to the shared local daemon & SQLite history)
or opens the Web Console in your default browser.

Options:
  --web              Open browser console instead of native Desktop binary
  --no-open          Ensure daemon is running and print URL without launching UI
  --daemon <url>     Explicit daemon URL
  --json             Output JSON
  -h, --help         Show this help message`;

export async function runUiCli(options: {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
} = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values } = parseArgs({
      args,
      options: {
        web: { type: "boolean" },
        "no-open": { type: "boolean" },
        daemon: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${UI_USAGE}\n`);
      return 0;
    }

    const url = await ensureDaemonRunning({
      explicitDaemon: values.daemon,
      env,
      fetchImpl,
      autoStart: true,
    });

    const desktopBin = values.web ? null : resolveDesktopExecutable();
    let launched: "desktop" | "browser" | "none" = "none";

    if (!values["no-open"]) {
      if (desktopBin) {
        const child = spawn(desktopBin, [], {
          detached: true,
          stdio: "ignore",
          env: { ...env, SWARM_DAEMON_URL: url },
        });
        child.unref();
        launched = "desktop";
      } else {
        const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
        const openArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
        const child = spawn(opener, openArgs, { detached: true, stdio: "ignore", env });
        child.unref();
        launched = "browser";
      }
    }

    const payload = { url, launched, desktopBinary: desktopBin };
    if (values.json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else if (launched === "desktop") {
      stdout.write(`Launched swarm-it Desktop attached to ${url}\n`);
    } else if (launched === "browser") {
      stdout.write(`Opened swarm-it Record Console at ${url}\n`);
    } else {
      stdout.write(`swarm-it Record Console ready at ${url}\n`);
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it ui: ${msg}\n`);
    return 1;
  }
}
