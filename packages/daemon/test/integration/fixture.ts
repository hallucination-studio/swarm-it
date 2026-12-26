import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { expect, onTestFinished } from "vitest";
import WebSocket from "ws";
import { WsEventEnvelopeSchema, type WsEventEnvelope, type WsClientMessage } from "@swarm-it/protocol";
import { createDaemonServer, type DaemonServerOptions } from "../../src/index.js";

export const gitOptions = { env: { GIT_CONFIG_GLOBAL: "/dev/null" } };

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

  async function api(method: "GET" | "POST" | "PATCH" | "DELETE", path: string,
    payload?: object, status = 200, token?: string) {
    const response = await app.inject({
      method, url: "/api" + path, payload, headers: token ? { authorization: "Bearer " + token } : {},
    });
    expect(response.statusCode, method + " " + path + " " + response.body).toBe(status);
    return response.statusCode === 204 ? undefined : response.json();
  }

  async function setup(cliType = "codex", role = "BUILDER") {
    const profile = await api("POST", "/profiles", {
      name: "Shell", binaryPath: "/bin/sh", cliType, tier: "T2_BUILDER",
    }, 201);
    const team = await api("POST", "/teams", { name: "Team", repoPath: cwd }, 201);
    const prefix = "/teams/" + team.id;
    const member = await api("POST", prefix + "/members", { profileId: profile.id, role, name: "Worker" }, 201);
    const endpoint = "/members/" + member.id;
    const url = "/webhooks/lifecycle/" + member.id;
    const token = daemon.webhookEngine.getToken(member.id)!;
    const hook = (name: string, fields = {}) => api("POST", url, {
      cliType, rawPayload: { [cliType === "agy" ? "hookEventName" : "hook_event_name"]: name, ...fields },
    }, 200, token);
    const create = (fields = {}) => api("POST", prefix + "/tasks", { title: "Test", specMarkdown: "", ...fields }, 201);
    async function assign(fields = {}) {
      const task = await create(fields);
      return api("POST", "/tasks/" + task.id + "/assign", { memberId: member.id });
    }
    return { profile, team, prefix, member, endpoint, url, token, hook, create, assign };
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
      // In sandboxes without TCP listeners, carry the HTTP upgrade and WS frames
      // over a duplex pair through the same HTTP server and ws protocol parser.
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
  return { daemon, cwd, api, setup, connect };
}
