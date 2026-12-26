import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { MAX_MAILBOX_HOPS } from "@swarm-it/protocol";
import { ApiError, createApiClient, resolveDaemonBaseUrl, resolveWsUrl, waitForDaemonReady } from "../src/lib/api";
import { SwarmWsClient } from "../src/lib/ws";
import { mockSockets, MockSocket } from "./socket";

const base = "http://localhost:4318";
const api = createApiClient(base + "/");
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  mockSockets();
  vi.stubGlobal("fetch", fetchMock.mockReset());
});

afterEach(() => {
  cleanup();
  delete window.__SWARM_DAEMON_URL__;
  delete window.__TAURI_INTERNALS__;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("daemon discovery", () => {
  it("prioritizes the injected URL, native bridge, environment and relative origin", async () => {
    vi.stubEnv("VITE_DAEMON_URL", "https://env///");
    const invoke = vi.fn().mockResolvedValue("http://desktop/");
    window.__SWARM_DAEMON_URL__ = "  http://injected/ ";
    window.__TAURI_INTERNALS__ = { invoke };
    expect(await resolveDaemonBaseUrl()).toBe("http://injected");
    expect(invoke).not.toHaveBeenCalled();
    window.__SWARM_DAEMON_URL__ = " ";
    expect(await resolveDaemonBaseUrl()).toBe("http://desktop");
    expect(invoke).toHaveBeenCalledWith("get_daemon_url");
    invoke.mockRejectedValueOnce(new Error("unavailable"));
    expect(await resolveDaemonBaseUrl()).toBe("https://env");
    invoke.mockResolvedValueOnce("");
    expect(await resolveDaemonBaseUrl()).toBe("https://env");
    delete window.__TAURI_INTERNALS__;
    vi.stubEnv("VITE_DAEMON_URL", "");
    expect(await resolveDaemonBaseUrl()).toBe("");
  });

  it("uses the page host for relative WS and preserves explicit origins and prefixes", () => {
    expect(resolveWsUrl("")).toBe("ws://" + location.host + "/ws");
    expect(resolveWsUrl("https://example.test/daemon/")).toBe("wss://example.test/daemon/ws");
    expect(resolveWsUrl(base)).toBe("ws://localhost:4318/ws");
  });
});

describe("WebSocket lifecycle", () => {
  it("waits through network errors, HTTP failures and negative health with capped backoff", async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValueOnce(new Error("starting"))
      .mockResolvedValueOnce(Response.json({ ok: true }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: false }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const client = new SwarmWsClient({
      getWsUrl: () => resolveWsUrl(base),
      waitForReady: () => waitForDaemonReady(base, { initialDelayMs: 10, maxDelayMs: 25, maxAttempts: 4 }),
    });
    const connecting = client.connect();
    await vi.advanceTimersByTimeAsync(54);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(MockSocket.instances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await connecting;
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe(base + "/api/health");
      expect(init?.method).toBe("GET");
    }
    expect(MockSocket.instances.map(s => s.url)).toEqual(["ws://localhost:4318/ws"]);
    client.disconnect();
  });

  it("cancels backoff, limits attempts and never opens a disconnected pending client", async () => {
    fetchMock.mockImplementation(async () => Response.json({ ok: false }));
    await expect(waitForDaemonReady("", { initialDelayMs: 0, maxAttempts: 2 })).rejects.toThrow("ready");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const controller = new AbortController();
    const ready = waitForDaemonReady("", { signal: controller.signal, initialDelayMs: 10000 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    controller.abort();
    await expect(ready).rejects.toHaveProperty("name", "AbortError");
    const client = new SwarmWsClient({ getWsUrl: () => "ws://test", waitForReady: async () => true });
    const pending = client.connect();
    client.disconnect();
    await pending;
    expect(MockSocket.instances).toHaveLength(0);
  });

  it("filters invalid frames and resubscribes only to current teams after a gated reconnect", async () => {
    vi.useFakeTimers();
    const onEvent = vi.fn();
    const waitForReady = vi.fn(async () => true);
    const client = new SwarmWsClient({ getWsUrl: () => "ws://test", waitForReady, onEvent });
    client.subscribe("old");
    await client.connect();
    const first = MockSocket.instances[0];
    first.open();
    first.onmessage?.({ data: "{" });
    first.receive({ type: "task.updated" });
    first.receive({ type: "unknown" });
    const event = { type: "member.pty_data", teamId: "old", memberId: "m", chunk: "ok" };
    first.receive(event);
    expect(onEvent).toHaveBeenCalledExactlyOnceWith(event);
    client.unsubscribe("old");
    client.subscribe("new");
    client.send({ type: "ping" });
    expect(first.frames()).toEqual([
      { type: "subscribe", teamId: "old" }, { type: "unsubscribe", teamId: "old" },
      { type: "subscribe", teamId: "new" }, { type: "ping" },
    ]);
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(waitForReady).toHaveBeenCalledTimes(2);
    const second = MockSocket.instances[1];
    second.open();
    expect(second.frames()).toEqual([{ type: "subscribe", teamId: "new" }]);
    client.disconnect();
    await vi.advanceTimersByTimeAsync(30000);
    expect(MockSocket.instances).toHaveLength(2);
  });
});

describe("daemon REST contract", () => {
  it("unwraps entities, lists and detail without losing members or tasks", async () => {
    const profile = { id: "p" };
    const detail = { team: { id: "a/b" }, members: [], tasks: [] };
    fetchMock.mockResolvedValueOnce(Response.json({ profiles: [profile] }))
      .mockResolvedValueOnce(Response.json({ data: { profile } }))
      .mockResolvedValueOnce(Response.json(detail))
      .mockResolvedValueOnce(Response.json([detail.team]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await api.listProfiles()).toEqual([profile]);
    expect(await api.updateProfile("p", { tier: "T3_SCOUT" })).toEqual(profile);
    expect(await api.getTeamDetail("a/b")).toEqual(detail);
    expect(await api.listTeams()).toEqual([detail.team]);
    await api.deleteTeam("a/b");
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [base + "/api/profiles", "GET"], [base + "/api/profiles/p", "PATCH"],
      [base + "/api/teams/a%2Fb", "GET"], [base + "/api/teams", "GET"], [base + "/api/teams/a%2Fb", "DELETE"],
    ]);
    expect(fetchMock.mock.calls[1][1]?.body).toBe('{"tier":"T3_SCOUT"}');
  });

  it("blocks over-limit mail locally and preserves the server's 400 message at the limit", async () => {
    const body = { toMemberId: "b", content: "hi", hopCount: MAX_MAILBOX_HOPS };
    await expect(api.sendMailboxMessage("t", { ...body, hopCount: 5 })).rejects.toBeInstanceOf(ApiError);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Bad Request", message: "Unknown member" }, { status: 400 }));
    await expect(api.sendMailboxMessage("t", body)).rejects.toMatchObject({ status: 400, message: "Unknown member" });
    expect(fetchMock).toHaveBeenCalledWith(base + "/api/teams/t/mailbox", expect.objectContaining({ method: "POST", body: JSON.stringify(body) }));
  });
});

it("uses team-scoped collections and handles plain text daemon failures", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ members: [{ id: "m" }] }))
    .mockResolvedValueOnce(Response.json({ tasks: [{ id: "k" }] }))
    .mockResolvedValueOnce(new Response("Worktree is busy", { status: 409 }));
  expect(await api.listMembers("t")).toEqual([{ id: "m" }]);
  expect(await api.listTasks("t")).toEqual([{ id: "k" }]);
  await expect(api.cleanupWorktree("m")).rejects.toMatchObject({ status: 409, message: "Worktree is busy" });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    base + "/api/teams/t/members", base + "/api/teams/t/tasks", base + "/api/members/m/worktree",
  ]);
});

it("retries a rejected readiness check without constructing a socket early", async () => {
  vi.useFakeTimers();
  const waitForReady = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(true);
  const status = vi.fn();
  const ws = new SwarmWsClient({ getWsUrl: () => "ws://test", waitForReady, onStatus: status });
  await ws.connect();
  expect(status).toHaveBeenLastCalledWith("Disconnected");
  expect(MockSocket.instances).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(500);
  expect(waitForReady).toHaveBeenCalledTimes(2);
  expect(MockSocket.instances).toHaveLength(1);
  MockSocket.instances[0].open();
  expect(status).toHaveBeenLastCalledWith("Connected");
  ws.disconnect();
});
