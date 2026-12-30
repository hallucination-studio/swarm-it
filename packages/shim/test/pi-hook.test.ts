import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPiHookExtension,
  extractLastAssistantText,
  type PiExtensionApi,
  type PiHookHandler,
  type PiHookName,
} from "../src/index.js";
import swarmPiHook, {
  createPiHookExtension as createTemplate,
  extractLastAssistantText as extractTemplateText,
} from "../templates/swarm-pi-hook.js";

function mockPi() {
  const hooks = {} as Record<PiHookName, PiHookHandler>;
  const sendUserMessage = vi.fn(async (_message: string) => {});
  const pi: PiExtensionApi = {
    on(name, handler) { hooks[name] = handler; },
    sendUserMessage,
  };
  return { pi, hooks, sendUserMessage };
}

const env = { SWARM_DAEMON_URL: " http://localhost:4318/// ", SWARM_MEMBER_ID: "a b", SWARM_TOKEN: "test" };
const messages = [
  { role: "assistant", content: "old" },
  { role: "user", content: "question" },
  { role: "assistant", content: [
    { type: "text", text: "one" },
    { type: "thinking", text: "hidden" },
    { type: "text", text: "two" },
  ] },
  { role: "toolResult", content: "result" },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each([
  { name: "package", create: createPiHookExtension, extract: extractLastAssistantText },
  { name: "standalone template", create: createTemplate, extract: extractTemplateText },
])("$name", ({ create, extract }) => {
  it("extracts only the last assistant's text", () => {
    expect(extract()).toBeUndefined();
    expect(extract([])).toBeUndefined();
    expect(extract([{ role: "user", content: "hi" }])).toBeUndefined();
    expect(extract(messages.slice(0, 2))).toBe("old");
    expect(extract(messages)).toBe("one\ntwo");
  });

  it("forwards the lifecycle and applies tool and continuation decisions", async () => {
    const { pi, hooks, sendUserMessage } = mockPi();
    const onBlock = vi.fn();
    const decisions = [
      { action: "allow" },
      { action: "allow" },
      { action: "allow" },
      { action: "deny", reason: "forbidden" },
      { action: "block" },
      { action: "allow" },
      { action: "continue", reason: "fallback", injectMessage: "go on" },
      { action: "block", reason: "retry" },
      { action: "allow", injectMessage: "ignored" },
      { action: "continue" },
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(decisions.shift()));
    create({ env, fetchImpl, onBlock })(pi);
    const session = { sessionId: "s" };
    const start = { turn: 1 };
    const tool = { toolName: "read", toolCallId: "1", input: { path: "a" }, cwd: "/dir" };
    const denied = { toolName: "write", toolCallId: "2" };
    const result = { ...tool, isError: true, error: "missing", content: [{ type: "text", text: "missing" }] };
    await hooks.session_start(session);
    await hooks.agent_start(start);
    expect(await hooks.tool_call(tool)).toBeUndefined();
    expect(onBlock).not.toHaveBeenCalled();
    for (const reason of ["forbidden", "Blocked by swarm-it policy"]) {
      expect(await hooks.tool_call(denied)).toEqual({ block: true, reason });
      expect(onBlock).toHaveBeenLastCalledWith({ toolName: "write", event: denied, reason });
    }
    expect(onBlock).toHaveBeenCalledTimes(2);
    await hooks.tool_result(result);
    const stringMessages = messages.slice(0, 2);
    await hooks.agent_end({ messages: stringMessages });
    await hooks.agent_end({ messages });
    await hooks.agent_end({});
    await hooks.agent_end({});
    expect(sendUserMessage.mock.calls).toEqual([["go on"], ["retry"]]);
    expect(fetchImpl.mock.calls.map(([url, init]) => {
      expect(url).toBe("http://localhost:4318/api/webhooks/lifecycle/a%20b");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer test" });
      return JSON.parse(String(init?.body));
    })).toEqual([
      { hook_event_name: "session_start", ...session },
      { hook_event_name: "agent_start", ...start },
      { hook_event_name: "tool_call", ...tool },
      { hook_event_name: "tool_call", ...denied, input: {} },
      { hook_event_name: "tool_call", ...denied, input: {} },
      { hook_event_name: "tool_result", ...result },
      { hook_event_name: "agent_end", messages: stringMessages, lastAssistantMessage: "old" },
      { hook_event_name: "agent_end", messages, lastAssistantMessage: "one\ntwo" },
      { hook_event_name: "agent_end" },
      { hook_event_name: "agent_end" },
    ].map((rawPayload) => ({ cliType: "pi", rawPayload })));
  });

  it("reports network, HTTP, invalid decisions and aborts while failing open", async () => {
    const { pi, hooks } = mockPi();
    const onDiagnostic = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(Response.json({ action: "block", reason: 3 }))
      .mockImplementationOnce(async (_, init) =>
        new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))));
    create({ env: { ...env, SWARM_HOOK_TIMEOUT_MS: "5" }, fetchImpl, onDiagnostic })(pi);
    for (let i = 0; i < 4; i++) expect(await hooks.tool_call({})).toBeUndefined();
    expect(onDiagnostic).toHaveBeenCalledTimes(4);
    expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining("offline"));
    expect(onDiagnostic).toHaveBeenCalledWith(expect.stringContaining("HTTP 500"));
  });

  it("blocks tools and throws for other failed events in fail-closed mode", async () => {
    const { pi, hooks } = mockPi();
    const onBlock = vi.fn();
    create({ env: { SWARM_FAIL_CLOSED: "1" }, onDiagnostic: vi.fn(), onBlock })(pi);
    const event = { toolName: "write" };
    expect(await hooks.tool_call(event)).toEqual({ block: true, reason: "Webhook failed" });
    expect(onBlock).toHaveBeenCalledWith({ toolName: "write", event, reason: "Webhook failed" });
    await expect(hooks.agent_end({})).rejects.toThrow(/SWARM_WEBHOOK_URL/);
  });

  it("falls back to /api/webhooks/ingest with SWARM_RUN_ID and forwards token usage from tool_result and agent_end", async () => {
    const { pi, hooks, sendUserMessage } = mockPi();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true, decision: { action: "allow" } }))
      .mockResolvedValueOnce(
        Response.json({ ok: true, decision: { action: "continue", injectMessage: "verify tests" } }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true, decision: { action: "allow" } }));

    create({
      env: {
        SWARM_DAEMON_URL: "http://127.0.0.1:4318///",
        SWARM_RUN_ID: "run-pi-1",
        SWARM_EXTERNAL_MEMBER_ID: "pi-sub-1",
        SWARM_TOKEN: "ingest-secret",
      },
      fetchImpl,
    })(pi);

    await hooks.tool_result({
      toolName: "read",
      toolCallId: "tc-1",
      input: { path: "src/app.ts" },
      details: { usage: { input: 30, output: 10, totalTokens: 40 } },
    });

    await hooks.agent_end({
      messages: [
        { role: "user", content: "implement" },
        {
          role: "assistant",
          content: [{ type: "text", text: "Implemented changes" }],
          usage: { input: 100, output: 50, cacheRead: 25, cacheWrite: 5, totalTokens: 180 },
        },
      ],
    });

    await hooks.agent_end({
      usage: { inputTokens: 200, outputTokens: 80, totalTokens: 280, mode: "cumulative" },
      messages: [{ role: "assistant", content: "Done" }],
    });

    expect(sendUserMessage).toHaveBeenCalledWith("verify tests");
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    const [firstCall, secondCall, thirdCall] = fetchImpl.mock.calls.map(([url, init]) => ({
      url,
      headers: init?.headers,
      body: JSON.parse(String(init?.body)),
    }));

    expect(firstCall.url).toBe("http://127.0.0.1:4318/api/webhooks/ingest");
    expect(firstCall.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer ingest-secret",
    });
    expect(firstCall.body).toEqual({
      runId: "run-pi-1",
      externalMemberId: "pi-sub-1",
      cliType: "pi",
      rawPayload: expect.objectContaining({
        hook_event_name: "tool_result",
        toolName: "read",
        usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
      }),
      usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
      member: { currentWork: "Running read: src/app.ts" },
    });

    expect(secondCall.body).toEqual({
      runId: "run-pi-1",
      externalMemberId: "pi-sub-1",
      cliType: "pi",
      rawPayload: expect.objectContaining({
        hook_event_name: "agent_end",
        lastAssistantMessage: "Implemented changes",
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 25,
          cacheWriteTokens: 5,
          totalTokens: 180,
        },
      }),
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 25,
        cacheWriteTokens: 5,
        totalTokens: 180,
      },
      member: { currentWork: "Implemented changes" },
    });

    expect(thirdCall.body.usage).toEqual({
      inputTokens: 200,
      outputTokens: 80,
      totalTokens: 280,
      mode: "cumulative",
    });
  });

  it("forwards SWARM_RUN_ID in lifecycle mode when SWARM_MEMBER_ID is also set", async () => {
    const { pi, hooks } = mockPi();
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ action: "allow" }));
    create({
      env: { ...env, SWARM_RUN_ID: "run-pi-2" },
      fetchImpl,
    })(pi);

    await hooks.agent_end({
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      messages: [{ role: "assistant", content: "hi" }],
    });

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://localhost:4318/api/webhooks/lifecycle/a%20b");
    expect(JSON.parse(String(init?.body))).toEqual({
      cliType: "pi",
      runId: "run-pi-2",
      rawPayload: expect.objectContaining({
        hook_event_name: "agent_end",
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      }),
    });
  });
});

it("loads the default Pi extension using the runtime environment", async () => {
  const { pi, hooks, sendUserMessage } = mockPi();
  vi.stubEnv("SWARM_WEBHOOK_URL", "https://example.org/hook");
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ action: "continue", reason: "more" }));
  vi.stubGlobal("fetch", fetchImpl);
  swarmPiHook(pi);
  expect(Object.keys(hooks)).toEqual(["session_start", "agent_start", "tool_call", "tool_result", "agent_end"]);
  await hooks.agent_end({ messages });
  expect(fetchImpl).toHaveBeenCalledWith("https://example.org/hook", expect.anything());
  expect(sendUserMessage).toHaveBeenCalledWith("more");
});
