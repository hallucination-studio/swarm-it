#!/usr/bin/env node
import { parseArgs } from "node:util";
import { DEFAULT_DAEMON_PORT } from "@swarm-it/protocol";
import { createDaemonServer } from "./server/index.js";

const { values } = parseArgs({
  options: { port: { type: "string" }, db: { type: "string" }, "static-dir": { type: "string" } },
});
const port = Number(values.port ?? process.env.PORT ?? DEFAULT_DAEMON_PORT);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid daemon port");
const daemon = createDaemonServer({
  port, dbPath: values.db ?? process.env.SWARM_DB_PATH,
  staticDir: values["static-dir"] ?? process.env.SWARM_STATIC_DIR ?? process.env.STATIC_DIR,
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await daemon.stop();
}

try {
  const actualPort = await daemon.start();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.log("SWARM_DAEMON_READY port=" + actualPort);
} catch (error) {
  await shutdown();
  throw error;
}
