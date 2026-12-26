import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture } from "./fixture.js";

it("serves health and limits CORS to local and desktop clients", async () => {
  const { daemon } = fixture();
  for (const origin of ["http://localhost:5173", "http://127.0.0.1:4318", "tauri://localhost",
    "http://tauri.localhost", "https://tauri.localhost", "https://localhost.example.com"]) {
    const res = await daemon.app.inject({ url: "/api/health", headers: { origin } });
    expect(res.json()).toEqual({ ok: true, version: "0.1.0", uptimeMs: expect.any(Number) });
    expect(res.headers["access-control-allow-origin"]).toBe(origin.endsWith(".com") ? undefined : origin);
  }
});

it("routes REST, authenticated hooks, WS subscriptions and terminal I/O through the same daemon", async () => {
  const { daemon, api, setup, connect } = fixture();
  const { socket, send, events, flush } = await connect();
  const { profile, team, member, prefix, endpoint, hook, url, token, create } = await setup("agy", "LEAD");
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(await api("GET", "/profiles")).toEqual([profile]);
  expect(await api("PATCH", "/profiles/" + profile.id, { name: "Edited" })).toMatchObject({ name: "Edited" });
  await api("DELETE", "/profiles/" + profile.id, undefined, 409);
  expect(await api("GET", "/teams")).toMatchObject([{ leadMemberId: member.id }]);
  expect(await api("GET", prefix)).toMatchObject({ team: { id: team.id }, members: [member], tasks: [] });
  expect(await api("GET", prefix + "/members")).toEqual([member]);
  await api("GET", endpoint + "/diff", undefined, 400);
  await api("POST", url, {}, 401);
  await api("POST", url, {}, 401, "wrong");
  await api("POST", url, {}, 400, token);
  await api("POST", "/webhooks/lifecycle/missing", {}, 404);
  await flush();
  expect(events).toEqual([]);
  socket.send("{");
  send({ type: "subscribe", teamId: team.id });
  await flush();
  expect((await api("POST", endpoint + "/start")).pid).toBeGreaterThan(0);
  await api("POST", endpoint + "/start", undefined, 409);
  await hook("SessionStart", { conversationId: "session", transcriptPath: "transcript" });
  expect(daemon.db.getMember(member.id)).toMatchObject({ nativeSessionId: "session", transcriptPath: "transcript" });
  send({ type: "pty.resize", memberId: member.id, cols: 94, rows: 29 });
  send({ type: "pty.input", memberId: member.id, data: "stty size\r" });
  await api("POST", endpoint + "/input", { data: "echo http-$((1+2))\r" }, 204);
  await api("POST", endpoint + "/wake", { message: "echo wake-$((2+2))" });
  const output = () => events.map(e => e.type === "member.pty_data" ? e.chunk : "").join("");
  for (const text of ["29 94", "http-3", "wake-4"]) await expect.poll(output).toContain(text);
  expect(events).toContainEqual(expect.objectContaining({ type: "member.state_changed", nextState: "READY" }));
  expect(events).toContainEqual(expect.objectContaining({ type: "webhook.received", kind: "session_start" }));
  expect(await api("GET", prefix + "/events")).toMatchObject([{ eventKind: "session_start" }]);

  const first = await create();
  const second = await create({ dependsOn: [first.id] });
  await api("PATCH", "/tasks/" + first.id, { dependsOn: [second.id] }, 400);
  expect(await api("GET", prefix + "/tasks")).toEqual([first, second]);
  await api("PATCH", "/tasks/" + first.id, { status: "DONE" });
  expect(daemon.db.getTask(second.id)?.status).toBe("READY");
  send({ type: "unsubscribe", teamId: team.id });
  await flush();
  const count = events.length;
  await api("POST", endpoint + "/kill");
  await flush();
  expect(events).toHaveLength(count);
  await api("POST", endpoint + "/wake", { message: "no" }, 409);
  await api("POST", endpoint + "/start");
  await api("DELETE", prefix, undefined, 204);
  expect(daemon.ptySupervisor.isRunning(member.id)).toBe(false);
  expect(daemon.webhookEngine.getToken(member.id)).toBeUndefined();
  await api("DELETE", "/profiles/" + profile.id, undefined, 204);
  for (const path of ["", "/members", "/tasks", "/events", "/mailbox"]) await api("GET", prefix + path, undefined, 404);
  await api("DELETE", "/profiles/" + profile.id, undefined, 404);
  await api("POST", "/profiles", {}, 400);
});

it("serves the configured static directory alongside the API", async () => {
  const staticDir = mkdtempSync(join(tmpdir(), "swarm-static-"));
  try {
    writeFileSync(join(staticDir, "index.html"), "<h1>Swarm</h1>");
    const { daemon, api } = fixture({ staticDir });
    expect((await daemon.app.inject({ url: "/" })).body).toBe("<h1>Swarm</h1>");
    expect((await api("GET", "/health")).ok).toBe(true);
  } finally {
    rmSync(staticDir, { recursive: true, force: true });
  }
});

it("keeps stopped workers terminated on late hooks and allows a fresh session after restart", async () => {
  const { daemon, api, setup } = fixture();
  const { member, endpoint, hook, url, token } = await setup("agy");
  await api("POST", endpoint + "/start");
  await api("POST", endpoint + "/kill");
  await hook("SessionStart");
  await hook("Stop");
  expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("TERMINATED");
  daemon.webhookEngine.setToken(member.id, "replacement");
  await api("POST", url, {}, 401, token);
  await api("POST", endpoint + "/start");
  await api("POST", url, { cliType: "agy", rawPayload: { hookEventName: "SessionStart" } }, 200, "replacement");
  expect(daemon.db.getMember(member.id)?.lifecycleState).toBe("READY");
});

it("resumes a saved Pi session in a fresh PTY and sends its RPC prompt through stdin", async () => {
  const { daemon, api, setup, cwd } = fixture();
  const { member, endpoint, profile } = await setup("pi");
  writeFileSync(join(cwd, "pi"), '#!/bin/sh\nIFS= read -r line\necho "received:$line"\nread -r next\n', { mode: 0o755 });
  daemon.db.updateProfile(profile.id, { env: { PATH: cwd } });
  daemon.db.updateMember(member.id, { nativeSessionId: "saved", lifecycleState: "IDLE" });
  const next = await api("POST", endpoint + "/wake", { message: "resume me" });
  expect(next).toMatchObject({ lifecycleState: "WORKING", pid: expect.any(Number) });
  await expect.poll(() => daemon.ptySupervisor.getBuffer(member.id).getSnapshot(), { timeout: 4000 })
    .toContain('received:{"type":"prompt","message":"resume me"}');
});
