import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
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
  it("delivers PTY snapshots intact to listeners", async () => {
    const client = new SwarmWsClient({ getWsUrl: () => "ws://test" });
    const listener = vi.fn();
    client.listen(listener);
    await client.connect();
    const socket = MockSocket.instances[0];
    socket.open();
    const snapshot = { type: "member.pty_snapshot", runId: "r1", memberId: "m1", output: "\x1b[32mready\r\n" };
    socket.receive(snapshot);
    expect(listener).toHaveBeenCalledExactlyOnceWith(snapshot);
    client.disconnect();
  });

  it("waits through network errors, HTTP failures and negative health with capped backoff", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockRejectedValueOnce(new Error("starting"))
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

  it("filters invalid frames and resubscribes globally and to current runs after reconnect", async () => {
    vi.useFakeTimers();
    const onEvent = vi.fn();
    const waitForReady = vi.fn(async () => true);
    const client = new SwarmWsClient({ getWsUrl: () => "ws://test", waitForReady, onEvent });
    client.subscribe(undefined);
    client.subscribe("old");
    await client.connect();
    const first = MockSocket.instances[0];
    first.open();
    first.onmessage?.({ data: "{" });
    first.receive({ type: "run.updated" });
    first.receive({ type: "unknown" });
    const event = { type: "member.pty_data", runId: "old", memberId: "m", chunk: "ok" };
    first.receive(event);
    expect(onEvent).toHaveBeenCalledExactlyOnceWith(event);
    client.unsubscribe("old");
    client.subscribe("new");
    client.send({ type: "ping" });
    expect(first.frames()).toEqual([
      { type: "subscribe" },
      { type: "subscribe", runId: "old" },
      { type: "unsubscribe", runId: "old" },
      { type: "subscribe", runId: "new" },
      { type: "ping" },
    ]);
    first.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(waitForReady).toHaveBeenCalledTimes(2);
    const second = MockSocket.instances[1];
    second.open();
    expect(second.frames()).toEqual([{ type: "subscribe" }, { type: "subscribe", runId: "new" }]);
    client.disconnect();
    await vi.advanceTimersByTimeAsync(30000);
    expect(MockSocket.instances).toHaveLength(2);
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
});

describe("automated run REST contract", () => {
  it("exposes run and read-only member endpoints without legacy manual CRUD or probe APIs", () => {
    const removedMethods = [
      "listProfiles", "createProfile", "updateProfile", "deleteProfile", "runProfileProbe", "getProfileScorecard",
      "listTeams", "createTeam", "getTeamDetail", "updateTeam", "deleteTeam",
      "listMembers", "createMember", "startMember", "wakeMember", "handoffMember",
      "listTasks", "createTask", "updateTask", "assignTask",
      "listMailbox", "sendMailboxMessage", "mergeWorktree", "cleanupWorktree",
    ];
    for (const method of removedMethods) {
      expect((api as unknown as Record<string, unknown>)[method]).toBeUndefined();
    }
  });

  it("lists, creates, inspects, adjudicates, cancels and deletes runs", async () => {
    const run = { id: "a/b", title: "Audit", status: "RUNNING" };
    const createResp = { run, rootNode: { id: "n1" }, leadMember: { id: "m1" }, launchCommand: "swarm-it run -- codex" };
    const detail = { run, nodes: [], proposals: [], ledger: [], members: [], events: [], insights: { runId: "a/b" } };
    const cancelled = { ...run, status: "CANCELLED" };

    fetchMock
      .mockResolvedValueOnce(Response.json({ runs: [run] }))
      .mockResolvedValueOnce(Response.json(createResp))
      .mockResolvedValueOnce(Response.json(detail))
      .mockResolvedValueOnce(Response.json({ run: cancelled }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    expect(await api.listRuns()).toEqual([run]);
    expect(await api.createRun({ requirement: "Audit auth", cliType: "codex" })).toEqual(createResp);
    expect(await api.getRunDetail("a/b")).toEqual(detail);
    expect(await api.cancelRun("a/b")).toEqual(cancelled);
    await api.deleteRun("a/b");

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [base + "/api/runs", "GET"],
      [base + "/api/runs", "POST"],
      [base + "/api/runs/a%2Fb", "GET"],
      [base + "/api/runs/a%2Fb/cancel", "POST"],
      [base + "/api/runs/a%2Fb", "DELETE"],
    ]);
    expect(fetchMock.mock.calls[1][1]?.body).toBe('{"requirement":"Audit auth","cliType":"codex"}');
  });

  it("fetches member output, sends input, kills members, fetches read-only diffs and handles text errors", async () => {
    const output = { memberId: "m", output: "hello\r\n", byteLength: 7 };
    const diff = { memberId: "m", branchName: "feature/m", baseBranch: "main", files: [], unifiedDiff: "", aheadCommits: 0 };
    fetchMock
      .mockResolvedValueOnce(Response.json(output))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ member: { id: "m", status: "TERMINATED" } }))
      .mockResolvedValueOnce(Response.json(diff))
      .mockResolvedValueOnce(new Response("Diff unavailable", { status: 404 }));

    expect(await api.getMemberOutput("m")).toEqual(output);
    await api.sendMemberInput("m", { data: "ls\r" });
    expect(await api.killMember("m")).toEqual({ id: "m", status: "TERMINATED" });
    expect(await api.getWorktreeDiff("m")).toEqual(diff);
    await expect(api.getWorktreeDiff("m")).rejects.toMatchObject({ status: 404, message: "Diff unavailable" });

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [base + "/api/members/m/output", "GET"],
      [base + "/api/members/m/input", "POST"],
      [base + "/api/members/m/kill", "POST"],
      [base + "/api/members/m/diff", "GET"],
      [base + "/api/members/m/diff", "GET"],
    ]);
  });

  it("preserves structured daemon error messages", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: "Requirement cannot be empty" } }, { status: 400 }));
    await expect(api.createRun({ requirement: "" })).rejects.toBeInstanceOf(ApiError);
  });
});
