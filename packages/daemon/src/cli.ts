#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_STATE_FILENAME,
  DEFAULT_SQLITE_FILENAME,
  DEFAULT_SWARM_DIR_NAME,
} from "@swarm-it/protocol";
import { createDaemonServer } from "./server/index.js";

function autoDetectWebDist(): string | undefined {
  const candidate = resolve(import.meta.dirname, "../../../apps/web/dist");
  return existsSync(join(candidate, "index.html")) ? candidate : undefined;
}

const { values } = parseArgs({
  options: {
    port: { type: "string" },
    db: { type: "string" },
    "static-dir": { type: "string" },
    "state-file": { type: "string" },
    "no-state-file": { type: "boolean" },
  },
});
const port = Number(values.port ?? process.env.PORT ?? DEFAULT_DAEMON_PORT);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid daemon port");

const swarmHome = process.env.SWARM_HOME?.trim()
  ? resolve(process.env.SWARM_HOME.trim())
  : join(homedir(), DEFAULT_SWARM_DIR_NAME);
const defaultSharedDbPath = join(swarmHome, DEFAULT_SQLITE_FILENAME);
const rawDb = values.db ?? process.env.SWARM_DB_PATH;
const dbPath = rawDb?.trim()
  ? (rawDb.trim() === ":memory:" ? ":memory:" : resolve(rawDb.trim()))
  : defaultSharedDbPath;

const shouldWriteStateFile =
  !values["no-state-file"] &&
  (Boolean(values["state-file"]) || dbPath === defaultSharedDbPath);
const stateFilePath = values["state-file"]
  ? resolve(values["state-file"])
  : join(swarmHome, DEFAULT_DAEMON_STATE_FILENAME);

const staticDir = values["static-dir"] ?? process.env.SWARM_STATIC_DIR ?? process.env.STATIC_DIR ?? autoDetectWebDist();
const daemon = createDaemonServer({
  port,
  dbPath,
  staticDir,
  enableRootFallbackPage: true,
});

function cleanupStateFile() {
  if (!shouldWriteStateFile || !existsSync(stateFilePath)) return;
  try {
    const parsed = JSON.parse(readFileSync(stateFilePath, "utf8")) as { pid?: number };
    if (parsed.pid === process.pid) {
      rmSync(stateFilePath, { force: true });
    }
  } catch {
    // Ignore malformed or concurrently removed state file.
  }
}

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  cleanupStateFile();
  await daemon.stop();
}

try {
  const actualPort = await daemon.start();
  if (shouldWriteStateFile) {
    mkdirSync(swarmHome, { recursive: true });
    writeFileSync(
      stateFilePath,
      JSON.stringify(
        {
          pid: process.pid,
          port: actualPort,
          url: `http://127.0.0.1:${actualPort}`,
          dbPath,
          startedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("exit", cleanupStateFile);
  console.log("SWARM_DAEMON_READY port=" + actualPort);
} catch (error) {
  await shutdown();
  throw error;
}
