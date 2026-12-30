import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, constants, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPiHookTemplatePath, getShimCliPath } from "../src/index.js";

const cli = getShimCliPath();

async function invoke(args: string[], payload = {}, env: NodeJS.ProcessEnv = {}, script = cli) {
  const child = spawn(process.execPath, [script, ...args], {
    env,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(JSON.stringify(payload));
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

it("locates the executable and the standalone template from source and dist", async () => {
  const built = await import("@swarm-it/shim");
  expect(built.getShimCliPath()).toBe(cli);
  expect(built.getPiHookTemplatePath()).toBe(getPiHookTemplatePath());
  await access(cli, constants.X_OK);
  await access(getPiHookTemplatePath(), constants.R_OK);
});

it("accepts explicit and inferred types via the swarm-it-hook alias", async () => {
  const dir = await mkdtemp(join(process.cwd(), ".shim-test-"));
  try {
    const alias = join(dir, "swarm-it-hook");
    await symlink(cli, alias);
    const payload = { hook_event_name: "Stop" };
    const env = { SWARM_FAIL_CLOSED: "1" };
    expect(await invoke(["generic"], payload, env, alias)).toEqual({
      code: 1, stderr: expect.stringMatching(/SWARM_WEBHOOK_URL/), stdout: '{"action":"block","reason":"Webhook failed"}\n',
    });
    expect(await invoke([], payload, env, alias)).toEqual({
      code: 1, stderr: expect.stringMatching(/SWARM_WEBHOOK_URL/), stdout: '{"decision":"block","reason":"Webhook failed"}\n',
    });
  } finally {
    await rm(dir, { recursive: true });
  }
});

it("prints usage to the appropriate stream for help and unknown commands", async () => {
  for (const args of [
    ["--help"],
    ["hook", "-h"],
    ["run", "--help"],
    ["emit", "--help"],
    ["propose", "--help"],
    ["adjudicate", "--help"],
    ["fission", "--help"],
    ["escalate", "--help"],
    ["deliver", "--help"],
    ["ledger", "--help"],
  ]) {
    expect(await invoke(args)).toEqual({ code: 0, stdout: expect.stringContaining("Usage:"), stderr: "" });
  }
  expect(await invoke(["unknown"])).toEqual({ code: 1, stderr: expect.stringContaining("Usage:"), stdout: "" });
});

describe("live webhook", () => {
  let baseUrl: string;
  let request: unknown;
  const server = createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    request = {
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      contentType: req.headers["content-type"],
      body: JSON.parse(body),
    };
    res.writeHead(req.url === "/error" ? 500 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ action: "block", reason: "policy", injectMessage: "finish tests" }));
  });

  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
  });

  it.each([
    ["codex", { hook_event_name: "PreToolUse", tool_name: "read" }, '{"decision":"block","reason":"policy"}'],
    ["agy", { hookEventName: "Stop" }, '{"decision":"continue","reason":"finish tests"}'],
    ["generic", { hookEventName: "Stop" }, '{"action":"block","reason":"policy","injectMessage":"finish tests"}'],
    ["pi", { hook_event_name: "agent_end" }, '{"action":"block","reason":"policy","injectMessage":"finish tests"}'],
  ] as const)("posts authenticated %s payloads and prints one exact JSON line", async (cliType, rawPayload, output) => {
    const result = await invoke(["hook", cliType], rawPayload, {
      SWARM_DAEMON_URL: baseUrl, SWARM_MEMBER_ID: "one/two", SWARM_TOKEN: "token",
    });
    expect(result).toEqual({ code: 0, stdout: output + "\n", stderr: "" });
    expect(request).toEqual({
      method: "POST",
      url: "/api/webhooks/lifecycle/one%2Ftwo",
      auth: "Bearer token",
      contentType: "application/json",
      body: { cliType, rawPayload },
    });
  });

  it.each(["0", "1"])("handles HTTP failures with SWARM_FAIL_CLOSED=%s", async (mode) => {
    const result = await invoke(["hook", "agy"], { hookEventName: "PreToolUse" }, {
      SWARM_WEBHOOK_URL: baseUrl + "/error",
      SWARM_FAIL_CLOSED: mode,
    });
    expect(result.code).toBe(Number(mode));
    expect(result.stderr).toMatch(/HTTP 500/);
    expect(result.stdout).toBe(mode === "1" ? '{"decision":"deny","reason":"Webhook failed"}\n' : "{}\n");
  });
});

describe("live run and emit CLI subcommands", () => {
  let baseUrl: string;
  const received: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as Record<string, unknown>;
    received.push({ url: req.url ?? "", auth: req.headers.authorization, body: parsed });

    const now = "2026-12-26T00:00:00.000Z";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        run: {
          id: "run-live-1",
          externalRunId: parsed.externalRunId ?? null,
          title: "Live run",
          requirement: "Live requirement",
          repoPath: process.cwd(),
          baseBranch: "main",
          cliType: "generic",
          status: "RUNNING",
          progressPct: 0,
          totalNodes: 1,
          completedNodes: 0,
          readyNodes: 1,
          activeMemberCount: 1,
          totalMemberCount: 1,
          peakConcurrentMembers: 1,
          tokenUsage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 0,
          },
          createdAt: now,
          updatedAt: now,
        },
        member: {
          id: "mem-live-lead",
          runId: "run-live-1",
          externalMemberId: "lead",
          parentMemberId: null,
          name: "generic-lead",
          role: "LEAD",
          cliType: "generic",
          model: null,
          status: "ACTIVE",
          currentWork: "Running",
          currentTool: null,
          worktreePath: null,
          branchName: null,
          nativeSessionId: null,
          pid: null,
          tokenUsage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 0,
          },
          turnCount: 0,
          toolCallCount: 0,
          errorCount: 0,
          startedAt: now,
          updatedAt: now,
        },
        webhookToken: "live-lead-token",
        decision: { action: "allow" },
      }),
    );
  });

  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server.listening) {
      server.close();
      await once(server, "close");
    }
  });

  it("runs wrapped command with injected env, preserves child --help after --, and emits telemetry", async () => {
    received.length = 0;
    const script = [
      "console.log(JSON.stringify({ arg: process.argv[1], runId: process.env.SWARM_RUN_ID, memberId: process.env.SWARM_MEMBER_ID, token: process.env.SWARM_TOKEN }));",
    ].join(" ");
    const runResult = await invoke(
      ["run", "--daemon", baseUrl, "--title", "CLI E2E", "--", process.execPath, "-e", script, "--", "--help"],
      {},
      { PATH: process.env.PATH },
    );

    expect(runResult.code).toBe(0);
    expect(runResult.stderr).toBe("");
    expect(JSON.parse(runResult.stdout.trim())).toEqual({
      arg: "--help",
      runId: "run-live-1",
      memberId: "mem-live-lead",
      token: "live-lead-token",
    });

    expect(received).toHaveLength(2);
    expect(received[0]!.url).toBe("/api/webhooks/ingest");
    expect(received[0]!.body).toMatchObject({ event: { kind: "run_start" } });
    expect(received[1]!.url).toBe("/api/webhooks/ingest");
    expect(received[1]!.body).toMatchObject({
      runId: "run-live-1",
      memberId: "mem-live-lead",
      event: { kind: "run_complete" },
    });

    const emitResult = await invoke([
      "emit",
      "--daemon",
      baseUrl,
      "--run-id",
      "run-live-1",
      "--external-member-id",
      "sub-1",
      "--parent",
      "lead",
      "--role",
      "WORKER",
      "--event",
      "progress",
      "--work",
      "Writing tests",
      "--progress",
      "80",
      "--input-tokens",
      "250",
      "--output-tokens",
      "90",
      "--usage-mode",
      "delta",
    ]);
    expect(emitResult.code).toBe(0);
    expect(emitResult.stderr).toBe("");
    expect(received).toHaveLength(3);
    expect(received[2]!.url).toBe("/api/webhooks/ingest");
    expect(received[2]!.body).toMatchObject({
      runId: "run-live-1",
      externalMemberId: "sub-1",
      parentExternalMemberId: "lead",
      member: { role: "WORKER", currentWork: "Writing tests" },
      event: { kind: "progress", summary: "Writing tests" },
      progress: { progressPct: 80 },
      usage: { inputTokens: 250, outputTokens: 90, mode: "delta" },
    });
  });
});
