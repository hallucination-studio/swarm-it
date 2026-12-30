import { PassThrough, Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  extractCurrentWork,
  extractTokenUsage,
  formatCliOutput,
  inferCliType,
  readStdinWithLimit,
  resolveHookTimeoutMs,
  resolveWebhookTarget,
  resolveWebhookUrl,
  runHookCli,
} from "../src/index.js";

const whitespace = "   \t\n";

describe("inferCliType", () => {
  const env = { SWARM_CLI_TYPE: " Pi " };
  const both = { hook_event_name: "Stop", hookEventName: "Stop" };

  it.each(["codex", "agy", "pi", "generic"])("prioritizes explicit %s", (type) => {
    expect(inferCliType(` ${type.toUpperCase()} `, env, both)).toBe(type);
  });

  it("falls through invalid choices and checks snake case first", () => {
    expect(inferCliType("unknown", env, both)).toBe("pi");
    expect(inferCliType(undefined, { SWARM_CLI_TYPE: "generic" }, both)).toBe("generic");
    expect(inferCliType("", { SWARM_CLI_TYPE: "bad" }, both)).toBe("codex");
    expect(inferCliType(undefined, {}, { ...both, hook_event_name: 1 })).toBe("agy");
    expect(inferCliType(undefined, {}, { hookEventName: false })).toBe("generic");
    expect(inferCliType(undefined, {})).toBe("generic");
  });
});

describe.each([
  { type: "codex", key: "hook_event_name", pre: "block", stop: "block", prompt: "UserPromptSubmit", allow: {} },
  { type: "agy", key: "hookEventName", pre: "deny", stop: "continue", prompt: "PreInvocation", allow: { decision: "allow" } },
] as const)("$type output", ({ type, key, pre, stop, prompt, allow }) => {
  const tool = { [key]: "PreToolUse" };
  const end = { [key]: "Stop" };

  it("allows tools and stopping", () => {
    expect(formatCliOutput(type, tool, { action: "allow" })).toEqual(allow);
    expect(formatCliOutput(type, end, { action: "allow" })).toEqual(allow);
  });

  it.each(["deny", "block", "continue"] as const)("maps %s to the native decision", (action) => {
    const decision = { action, reason: "policy", injectMessage: "resume" };
    expect(formatCliOutput(type, tool, decision)).toEqual({ decision: pre, reason: "policy" });
    expect(formatCliOutput(type, end, decision)).toEqual({ decision: stop, reason: "resume" });
    expect(formatCliOutput(type, end, { action, reason: "unfinished" })).toEqual({
      decision: stop, reason: "unfinished",
    });
    expect(formatCliOutput(type, tool, { action })).toEqual({
      decision: pre, reason: "Blocked by swarm-it policy",
    });
    expect(formatCliOutput(type, end, { action })).toEqual({ decision: stop, reason: "Continue task" });
  });

  it("falls back to the policy message for a whitespace-only PreToolUse reason", () => {
    expect(formatCliOutput(type, tool, { action: "deny", reason: whitespace })).toEqual({
      decision: pre, reason: "Blocked by swarm-it policy",
    });
  });

  it("skips whitespace-only Stop messages and preserves meaningful text verbatim", () => {
    const decision = { action: "continue", injectMessage: whitespace } as const;
    expect(formatCliOutput(type, end, { ...decision, reason: whitespace })).toEqual({
      decision: stop, reason: "Continue task",
    });
    expect(formatCliOutput(type, end, { ...decision, reason: "  finish tests\n" })).toEqual({
      decision: stop, reason: "  finish tests\n",
    });
  });

  it.each(["SessionStart", prompt])("ignores whitespace-only context on %s", (event) => {
    expect(formatCliOutput(type, { [key]: event }, { action: "allow", injectMessage: whitespace })).toEqual({});
  });

  it.each(["SessionStart", prompt])("injects context only on allowed %s", (event) => {
    const payload = { [key]: event };
    const injectMessage = "context";
    const expected = type === "codex"
      ? { hookSpecificOutput: { hookEventName: event, additionalContext: injectMessage } }
      : { injectSteps: [{ systemMessage: { systemMessage: injectMessage } }] };
    expect(formatCliOutput(type, payload, { action: "allow", injectMessage })).toEqual(expected);
    expect(formatCliOutput(type, payload, { action: "allow" })).toEqual({});
    expect(formatCliOutput(type, payload, { action: "deny", injectMessage })).toEqual({});
  });

  it.each(["PostToolUse", "Unknown", null, type === "codex" ? "PreInvocation" : "UserPromptSubmit"])(
    "ignores %s", (event) => {
      expect(formatCliOutput(type, { [key]: event }, { action: "allow", injectMessage: "x" })).toEqual({});
      expect(formatCliOutput(type, { [key]: event }, { action: "block" })).toEqual({});
    },
  );
});

it.each(["pi", "generic"] as const)("preserves only defined canonical fields for %s", (type) => {
  const payload = { hook_event_name: "Stop" };
  const decision = { action: "continue", reason: "", injectMessage: "retry" } as const;
  expect(formatCliOutput(type, payload, decision)).toStrictEqual(decision);
  const blank = { action: "continue", reason: whitespace, injectMessage: whitespace } as const;
  expect(formatCliOutput(type, payload, blank)).toStrictEqual(blank);
  expect(formatCliOutput(type, payload, { action: "allow", reason: undefined })).toStrictEqual({ action: "allow" });
});

it("resolves explicit or member URLs and rejects incomplete configuration", () => {
  const env = { SWARM_DAEMON_URL: " http://localhost:4318/// ", SWARM_MEMBER_ID: " a/b ? " };
  expect(resolveWebhookUrl({ ...env, SWARM_WEBHOOK_URL: " https://example.org/x " })).toBe("https://example.org/x");
  expect(resolveWebhookUrl({ ...env, SWARM_WEBHOOK_URL: " " })).toBe("http://localhost:4318/api/webhooks/lifecycle/a%2Fb%20%3F");
  expect(resolveWebhookUrl({ SWARM_MEMBER_ID: "a" })).toBeUndefined();
  expect(resolveWebhookUrl({ ...env, SWARM_MEMBER_ID: " " })).toBeUndefined();
});

it("selects timeouts by event and honors positive integer overrides", () => {
  expect(resolveHookTimeoutMs("codex", { hook_event_name: "Stop" }, {})).toBe(60_000);
  expect(resolveHookTimeoutMs("agy", { hookEventName: "Stop" }, {})).toBe(60_000);
  expect(resolveHookTimeoutMs("pi", { hook_event_name: "agent_end" }, {})).toBe(60_000);
  expect(resolveHookTimeoutMs("generic", {}, {})).toBe(15_000);
  expect(resolveHookTimeoutMs("agy", { hookEventName: "Stop" }, { SWARM_HOOK_TIMEOUT_MS: " 17 " })).toBe(17);
  for (const value of ["0", "-1", "1.5", "100ms", "Infinity", ""]) {
    expect(resolveHookTimeoutMs("codex", { hook_event_name: "PreToolUse" }, { SWARM_HOOK_TIMEOUT_MS: value })).toBe(15_000);
  }
});

describe("readStdinWithLimit", () => {
  it("counts bytes and decodes UTF-8 split over chunks", async () => {
    const bytes = Buffer.from("界");
    expect(await readStdinWithLimit(Readable.from([bytes.subarray(0, 1), bytes.subarray(1)]), 3)).toBe("界");
    await expect(readStdinWithLimit(Readable.from(["界"]), 2)).rejects.toThrow(/exceeds/);
  });

  it("accepts exactly 2 MiB and rejects one more byte", async () => {
    const limit = Buffer.alloc(2 * 1024 * 1024);
    expect(await readStdinWithLimit(Readable.from([limit]))).toHaveLength(limit.length);
    await expect(readStdinWithLimit(Readable.from([limit, "x"]))).rejects.toThrow(/exceeds/);
  });
});

const url = { SWARM_WEBHOOK_URL: "http://localhost/hook" };
const preTool = JSON.stringify({ hook_event_name: "PreToolUse" });

async function run(input: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const code = await runHookCli({ env, stdin: Readable.from([input]), stdout, stderr, fetchImpl });
  return { code, out: stdout.read()?.toString() ?? "", err: stderr.read()?.toString() ?? "" };
}

it("posts empty stdin as an empty object without a token", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ action: "allow", other: true }));
  expect(await run("", url, fetchImpl)).toEqual({ code: 0, out: '{"action":"allow"}\n', err: "" });
  expect(fetchImpl).toHaveBeenCalledWith(url.SWARM_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cliType: "generic", rawPayload: {} }),
    signal: expect.any(AbortSignal),
  });
});

it.each([
  ["codex", { hook_event_name: "PreToolUse", tool_name: "read" }, '{"decision":"block","reason":"policy"}'],
  ["agy", { hookEventName: "Stop" }, '{"decision":"continue","reason":"go on"}'],
] as const)("authenticates and translates a successful %s webhook", async (cliType, rawPayload, output) => {
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    Response.json({ action: "block", reason: "policy", injectMessage: "go on" }));
  const result = await run(JSON.stringify(rawPayload), { ...url, SWARM_TOKEN: "secret" }, fetchImpl);
  expect(result).toEqual({ code: 0, out: output + "\n", err: "" });
  expect(fetchImpl).toHaveBeenCalledWith(url.SWARM_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer secret" },
    body: JSON.stringify({ cliType, rawPayload }),
    signal: expect.any(AbortSignal),
  });
});

const errors: Array<[string, NodeJS.ProcessEnv, typeof fetch]> = [
  ["missing URL", {}, async () => Response.json({ action: "allow" })],
  ["HTTP 500", url, async () => new Response(null, { status: 500 })],
  ["network error", url, async () => { throw new Error("offline"); }],
  ["malformed JSON response", url, async () => new Response("{")],
  ["unknown decision", url, async () => Response.json({ action: "approve" })],
  ["invalid reason", url, async () => Response.json({ action: "deny", reason: 5 })],
  ["timeout", { ...url, SWARM_HOOK_TIMEOUT_MS: "5" }, async (_, init) =>
    new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))],
];

describe.each(["0", "1"])("SWARM_FAIL_CLOSED=%s", (mode) => {
  const closed = mode === "1";
  it.each(errors)("handles %s", async (_, env, fetchImpl) => {
    const result = await run(preTool, { ...env, SWARM_FAIL_CLOSED: mode }, fetchImpl);
    expect(result.code).toBe(closed ? 1 : 0);
    expect(result.err).toMatch(/^swarm-it hook: .+\n$/);
    expect(result.out).toBe(closed ? '{"decision":"block","reason":"Webhook failed"}\n' : "{}\n");
  });

  it.each(["{", "null", "[]", "true", "42", '"string"', "oversized"])("rejects %s before fetch", async (value) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const input = value === "oversized" ? " ".repeat(2 * 1024 * 1024 + 1) : value;
    const result = await run(input, { ...url, SWARM_FAIL_CLOSED: mode }, fetchImpl);
    expect(result).toEqual({ code: closed ? 1 : 0, out: "{}\n", err: expect.stringMatching(/.+\n/) });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it("fails closed with a decision only for tool and stop events", async () => {
  for (const [event, decision] of [["PreToolUse", "deny"], ["Stop", "continue"], ["SessionStart", ""]]) {
    const result = await run(JSON.stringify({ hookEventName: event }), { SWARM_FAIL_CLOSED: "1" }, vi.fn());
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toEqual(decision ? { decision, reason: "Webhook failed" } : {});
  }
});

describe("extractTokenUsage and extractCurrentWork", () => {
  it("extracts token usage from usage, token_usage, and metrics.tokens", () => {
    expect(extractTokenUsage({ usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, totalTokens: 18, mode: "cumulative" } })).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      totalTokens: 18,
      mode: "cumulative",
    });
    expect(extractTokenUsage({ token_usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 20, total_tokens: 160 } })).toEqual({
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 20,
      totalTokens: 160,
    });
    expect(extractTokenUsage({ metrics: { tokens: { input: 7, output: 3, total: 10, mode: "delta" } } })).toEqual({
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10,
      mode: "delta",
    });
    expect(extractTokenUsage({ usage: { inputTokens: -1, outputTokens: "bad" } })).toBeUndefined();
    expect(extractTokenUsage({})).toBeUndefined();
  });

  it("extracts concise currentWork from prompt, tool call, or assistant message", () => {
    expect(extractCurrentWork({ currentWork: "  Inspecting   routes  " })).toBe("Inspecting routes");
    expect(extractCurrentWork({ prompt: "Refactor daemon webhook engine" })).toBe("Refactor daemon webhook engine");
    expect(extractCurrentWork({ hook_event_name: "PreToolUse", tool_name: "edit_file", tool_input: { file_path: "src/hook.ts" } })).toBe("Running edit_file: src/hook.ts");
    expect(extractCurrentWork({ hookEventName: "PostToolUse", toolName: "bash", toolInput: { command: "pnpm test" } })).toBe("Running bash: pnpm test");
    expect(extractCurrentWork({ lastAssistantMessage: "x".repeat(200) })).toBe(`${"x".repeat(157)}...`);
    expect(extractCurrentWork({})).toBeUndefined();
  });
});

describe("correlation and ingest fallback routing", () => {
  it("falls back to /api/webhooks/ingest when SWARM_DAEMON_URL + SWARM_RUN_ID is set without SWARM_MEMBER_ID", () => {
    expect(resolveWebhookTarget({
      SWARM_DAEMON_URL: "http://127.0.0.1:4318///",
      SWARM_RUN_ID: "run-42",
    })).toEqual({
      url: "http://127.0.0.1:4318/api/webhooks/ingest",
      mode: "ingest",
    });
    expect(resolveWebhookUrl({
      SWARM_DAEMON_URL: "http://127.0.0.1:4318",
      SWARM_RUN_ID: "run-42",
    })).toBe("http://127.0.0.1:4318/api/webhooks/ingest");
  });

  it("forwards runId in lifecycle mode when SWARM_RUN_ID is set", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ action: "allow" }));
    const payload = { hook_event_name: "TurnStart", prompt: "Build feature" };
    const result = await run(
      JSON.stringify(payload),
      {
        SWARM_DAEMON_URL: "http://127.0.0.1:4318",
        SWARM_MEMBER_ID: "mem-1",
        SWARM_RUN_ID: "run-9",
        SWARM_TOKEN: "tok-1",
      },
      fetchImpl,
    );
    expect(result).toEqual({ code: 0, out: "{}\n", err: "" });
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:4318/api/webhooks/lifecycle/mem-1",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tok-1" },
        body: JSON.stringify({ cliType: "codex", rawPayload: payload, runId: "run-9" }),
      }),
    );
  });

  it("posts structured ingest payload and unwraps WebhookIngestResponse decision", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        ok: true,
        decision: { action: "block", reason: "Protected path" },
      }),
    );
    const rawPayload = {
      hook_event_name: "PreToolUse",
      tool_name: "write_file",
      tool_input: { file_path: ".codex/hooks.json" },
      token_usage: { input_tokens: 50, output_tokens: 15, total_tokens: 65 },
    };
    const result = await run(
      JSON.stringify(rawPayload),
      {
        SWARM_DAEMON_URL: "http://127.0.0.1:4318",
        SWARM_RUN_ID: "run-99",
        SWARM_EXTERNAL_MEMBER_ID: "worker-2",
      },
      fetchImpl,
    );
    expect(result).toEqual({
      code: 0,
      out: '{"decision":"block","reason":"Protected path"}\n',
      err: "",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://127.0.0.1:4318/api/webhooks/ingest",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runId: "run-99",
          externalMemberId: "worker-2",
          cliType: "codex",
          rawPayload,
          usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
          member: { currentWork: "Running write_file: .codex/hooks.json" },
        }),
      }),
    );
  });
});
