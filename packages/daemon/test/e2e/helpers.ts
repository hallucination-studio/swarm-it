import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

export const repoRoot = resolve(import.meta.dirname, "../../../..");
export const daemonCliPath = join(repoRoot, "packages/daemon/dist/cli.js");
export const shimCliPath = join(repoRoot, "packages/shim/dist/cli.js");
export const webDistDir = join(repoRoot, "apps/web/dist");
export const desktopTauriConfPath = join(repoRoot, "apps/desktop/src-tauri/tauri.conf.json");

export async function waitFor<T>(
  predicate: () => Promise<T | undefined | false | null> | T | undefined | false | null,
  description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 30));
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

export interface StartedDaemon {
  child: ChildProcess;
  port: number;
  baseUrl: string;
}

export async function startBuiltDaemon(options: {
  dbPath: string;
  port?: number;
  staticDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<StartedDaemon> {
  if (!existsSync(daemonCliPath)) {
    throw new Error(`Built daemon CLI not found at ${daemonCliPath}. Run pnpm build first.`);
  }

  const args = [
    daemonCliPath,
    "--port",
    String(options.port ?? 0),
    "--db",
    options.dbPath,
  ];
  if (options.staticDir !== undefined) {
    args.push("--static-dir", options.staticDir);
  }

  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.on("data", chunk => {
    stderr += chunk.toString();
  });

  const port = await new Promise<number>((resolvePort, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for SWARM_DAEMON_READY. stderr:\n${stderr}`));
    }, 10_000);

    const rl = createInterface({ input: child.stdout });
    rl.on("line", line => {
      const match = /^SWARM_DAEMON_READY port=(\d+)$/.exec(line.trim());
      if (match) {
        clearTimeout(timer);
        rl.close();
        resolvePort(Number(match[1]));
      }
    });

    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      rl.close();
      reject(new Error(`Daemon exited prematurely (code=${code}, signal=${signal}). stderr:\n${stderr}`));
    });
  });

  return { child, port, baseUrl: `http://127.0.0.1:${port}` };
}

export async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    once(child, "exit").then(() => true),
    new Promise<false>(resolveDelay => setTimeout(() => resolveDelay(false), 5_000)),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

export async function runNodeScript(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", chunk => {
    stderr += chunk;
  });

  const timer = setTimeout(() => {
    child.kill("SIGTERM");
  }, options.timeoutMs ?? 20_000);

  const [code] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
  clearTimeout(timer);
  return { code, stdout, stderr };
}
