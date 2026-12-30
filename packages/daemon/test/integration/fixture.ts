import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { expect, onTestFinished } from "vitest";
import WebSocket from "ws";
import { WsEventEnvelopeSchema, type WsClientMessage, type WsEventEnvelope } from "@swarm-it/protocol";
import { createDaemonServer, type DaemonServerOptions } from "../../src/index.js";

export const gitOptions = { env: { GIT_CONFIG_GLOBAL: "/dev/null" } };

export function codexStub() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-codex-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const binaryPath = join(dir, "codex");
  writeFileSync(binaryPath, "#!/bin/sh\nexec cat\n", { mode: 0o755 });
  return binaryPath;
}

export function fixture(options: DaemonServerOptions = {}, git = false) {
  const cwd = mkdtempSync(join(tmpdir(), "swarm-it-"));
  const daemon = createDaemonServer({ ...options, gitOptions });
  const { app } = daemon;
  onTestFinished(async () => {
    await daemon.stop();
    rmSync(cwd, { recursive: true, force: true });
  });
  if (git) {
    const run = (...args: string[]) => execFileSync("git", [
      "-c", "user.name=test", "-c", "user.email=test@local", ...args,
    ], { cwd, env: { ...process.env, ...gitOptions.env } });
    run("init", "-q", "-b", "main");
    writeFileSync(join(cwd, "base"), "before");
    run("add", ".");
    run("commit", "-qm", "initial");
  }

  async function api(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    payload?: object,
    status = 200,
    token?: string,
  ) {
    const response = await app.inject({
      method,
      url: "/api" + path,
      payload,
      headers: token ? { authorization: "Bearer " + token } : {},
    });
    expect(response.statusCode, method + " " + path + " " + response.body).toBe(status);
    return response.statusCode === 204 ? undefined : response.json();
  }

  async function ingest(payload: object, status = 200, token?: string) {
    return api("POST", "/webhooks/ingest", payload, status, token);
  }

  async function connect() {
    await app.ready();
    let socket: WebSocket;
    try {
      const port = await daemon.start(0);
      expect((await fetch("http://127.0.0.1:" + port + "/api/health")).status).toBe(200);
      socket = new WebSocket("ws://127.0.0.1:" + port + "/ws");
    } catch (error) {
      const err = error as { code?: string; cause?: { code?: string } };
      if ((err.code ?? err.cause?.code) !== "EPERM") throw error;
      socket = new WebSocket("ws://127.0.0.1/ws", {
        createConnection() {
          const [client, server] = duplexPair();
          app.server.emit("connection", server);
          return client as Socket;
        },
      });
    }
    const events: WsEventEnvelope[] = [];
    socket.on("message", data => events.push(WsEventEnvelopeSchema.parse(JSON.parse(data.toString()))));
    await once(socket, "open");
    const send = (message: WsClientMessage) => socket.send(JSON.stringify(message));
    async function flush() {
      const received = once(socket, "pong");
      send({ type: "ping" });
      await received;
    }
    return { socket, events, send, flush };
  }

  return { daemon, cwd, api, ingest, connect };
}
