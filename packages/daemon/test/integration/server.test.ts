import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SwarmDatabase, WorktreeManager, createDaemonServer } from "../../src/index.js";
import { codexStub, fixture, gitOptions } from "./fixture.js";

it("serves health and limits CORS to local HTTP origins", async () => {
  const { daemon } = fixture();
  for (const origin of [
    "http://localhost:5173",
    "http://127.0.0.1:4318",
  ]) {
    const res = await daemon.app.inject({ url: "/api/health", headers: { origin } });
    expect(res.json()).toEqual({ ok: true, version: "0.2.0", uptimeMs: expect.any(Number) });
    expect(res.headers["access-control-allow-origin"]).toBe(origin);
  }
  for (const origin of [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    "https://localhost.example.com",
  ]) {
    const res = await daemon.app.inject({ url: "/api/health", headers: { origin } });
    expect(res.json()).toEqual({ ok: true, version: "0.2.0", uptimeMs: expect.any(Number) });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  }
});

it("serves static files with SPA fallback while keeping unknown /api and /ws routes as 404", async () => {
  const staticDir = mkdtempSync(join(tmpdir(), "swarm-static-"));
  try {
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><html><body><h1>Swarm</h1></body></html>");
    const { daemon, api } = fixture({ staticDir });

    const root = await daemon.app.inject({ method: "GET", url: "/" });
    expect(root.statusCode).toBe(200);
    expect(root.body).toContain("<h1>Swarm</h1>");

    const spa = await daemon.app.inject({ method: "GET", url: "/runs/run-123?tab=frontier" });
    expect(spa.statusCode).toBe(200);

    const apiMissing = await daemon.app.inject({ method: "GET", url: "/api/does-not-exist" });
    expect(apiMissing.statusCode).toBe(404);

    const wsGet = await daemon.app.inject({ method: "GET", url: "/ws" });
    expect(wsGet.statusCode).toBe(404);

    expect((await api("GET", "/health")).ok).toBe(true);
  } finally {
    rmSync(staticDir, { recursive: true, force: true });
  }
});

it("serves a clean root HTML fallback page when staticDir is omitted and enableRootFallbackPage is true", async () => {
  const { daemon } = fixture({ enableRootFallbackPage: true });
  const res = await daemon.app.inject({ method: "GET", url: "/" });
  expect(res.statusCode).toBe(200);
  expect(res.headers["content-type"]).toContain("text/html");
  expect(res.body).toContain("swarm-it AND-OR Frontier Engine");
});

it("initializes frontier runs, fans out pulses up to maxConcurrency, streams PTY output, cancels, and deletes", async () => {
  const stub = codexStub();
  const { daemon, api, connect } = fixture({
    binaryResolver: cli => (cli === "codex" ? stub : null),
  });
  const { send, events, flush } = await connect();
  send({ type: "subscribe" });
  await flush();

  // Root EXPLORE_OR with candidateCount=3 spawns 3 isolated OR contender pulses immediately!
  const created = await api("POST", "/runs", {
    requirement: "Design lock-free frontier scheduler",
    cliType: "codex",
    mode: "EXPLORE_OR",
    candidateCount: 3,
    maxConcurrency: 4,
  }, 201);

  expect(created.run).toMatchObject({
    status: "RUNNING",
    cliType: "codex",
    mode: "EXPLORE_OR",
    activeMemberCount: 3,
    totalMemberCount: 3,
  });
  expect(created.rootNode).toMatchObject({
    kind: "OR",
    status: "RUNNING",
    candidateCount: 3,
    spawnedCandidates: 3,
  });

  const runId = created.run.id as string;
  const firstPulseId = created.leadMember.id as string;

  await api("POST", `/members/${firstPulseId}/input`, { data: "echo hello-frontier-pulse\r" }, 204);
  const outputStream = () => events.map(e => (e.type === "member.pty_data" ? e.chunk : "")).join("");
  await expect.poll(outputStream).toContain("hello-frontier-pulse");

  const detail = await api("GET", `/runs/${runId}`);
  expect(detail.nodes).toHaveLength(1);
  expect(detail.members).toHaveLength(3);
  expect(detail.insights.peakConcurrentMembers).toBe(3);

  const cancelled = await api("POST", `/runs/${runId}/cancel`);
  expect(cancelled).toMatchObject({ id: runId, status: "CANCELLED", activeMemberCount: 0 });
  expect(daemon.ptySupervisor.isRunning(firstPulseId)).toBe(false);

  await api("DELETE", `/runs/${runId}`, undefined, 204);
  await api("GET", `/runs/${runId}`, undefined, 404);
});

it("supports member kill, missing worktree diff 400, and read-only Git diff", async () => {
  const { daemon, api, cwd } = fixture({}, true);
  const run = daemon.db.createRun({
    title: "Diff Run",
    requirement: "Check diff",
    repoPath: cwd,
    baseBranch: "main",
    cliType: "codex",
  });
  const wtMgr = new WorktreeManager(gitOptions);
  const { worktreePath, branchName } = wtMgr.createWorktree(cwd, "main", run.id.slice(0, 8), "w1");
  const member = daemon.db.createMember(run.id, {
    name: "Builder",
    role: "BUILDER",
    cliType: "codex",
    status: "ACTIVE",
    worktreePath,
    branchName,
  });
  const noWtMember = daemon.db.createMember(run.id, {
    name: "Judge",
    role: "JUDGE",
    cliType: "codex",
    status: "ACTIVE",
  });

  await api("GET", `/members/${noWtMember.id}/diff`, undefined, 400);
  writeFileSync(join(worktreePath, "base"), "updated-by-builder\n");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "status"], { cwd: worktreePath, ...gitOptions });

  const diff = await api("GET", `/members/${member.id}/diff`);
  expect(diff).toMatchObject({ memberId: member.id, branchName, baseBranch: "main" });
  expect(diff.unifiedDiff).toContain("+updated-by-builder");

  const killed = await api("POST", `/members/${noWtMember.id}/kill`);
  expect(killed).toMatchObject({ id: noWtMember.id, status: "TERMINATED", pid: null });
});

it("reconciles dead local PIDs on daemon startup and fails runs when initial PTY spawn throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-reconcile-"));
  const dbPath = join(dir, "swarm.db");
  try {
    const seed = new SwarmDatabase(dbPath);
    const run = seed.createRun({ title: "Orphaned", requirement: "Crashed daemon", status: "RUNNING" });
    const member = seed.createMember(run.id, {
      name: "Pulse",
      role: "BUILDER",
      status: "ACTIVE",
      pid: 999998,
    });
    seed.recomputeRunStats(run.id);
    seed.close();

    const daemon = createDaemonServer({ dbPath });
    try {
      expect(daemon.db.getMember(member.id)?.status).toBe("TERMINATED");
      expect(daemon.db.getRun(run.id)?.status).toBe("FAILED");
    } finally {
      await daemon.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const failing = fixture({
    binaryResolver: cli => (cli === "codex" ? "/nonexistent/codex" : null),
    ptySpawn: () => {
      throw new Error("PTY spawn failure");
    },
  });
  await failing.api("POST", "/runs", { requirement: "   \n\t " }, 400);
  const created = await failing.api("POST", "/runs", {
    requirement: "Launch failing direct pulse",
    cliType: "codex",
    mode: "DIRECT_LEAF",
  }, 201);
  expect(created.run).toMatchObject({
    status: "FAILED",
    activeMemberCount: 0,
    summary: "PTY spawn failure",
  });
});
