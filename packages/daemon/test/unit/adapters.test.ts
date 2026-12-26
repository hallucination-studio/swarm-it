import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProfile, TeamMember } from "@swarm-it/protocol";
import { AdapterRegistry, AgyAdapter, CodexAdapter, getCodexHomeDir, PiAdapter } from "../../src/adapters/index.js";
import { buildMemberEnv } from "../../src/pty/supervisor.js";
import { git, WorktreeManager } from "../../src/worktree/manager.js";

const timestamps = { createdAt: "now", updatedAt: "now" };
const profile: AgentProfile = {
  ...timestamps, id: "a", name: "Builder", binaryPath: "/bin/my-agent", cliType: "codex",
  args: ["--verbose"], env: { A: "1", B: "2" }, tier: "T2_BUILDER", probeStatus: "UNPROBED", passRate: 0,
};
const env = { B: "3", SWARM_CLI_TYPE: "wrong" };
const options = { shimCliPath: "/opt/swarm it/cli.js", piHookTemplatePath: "/opt/swarm it/swarm-pi-hook.ts" };
const registry = new AdapterRegistry();
let member: TeamMember;
let sandbox: string;
let root: string;
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "swarm-hooks-"));
  vi.stubEnv("TMPDIR", sandbox);
  vi.stubEnv("HOME", join(sandbox, "home"));
  root = join(sandbox, "repo");
  mkdirSync(root);
  member = {
    ...timestamps, id: "m", profileId: "a", teamId: "t", name: "A", role: "BUILDER",
    lifecycleState: "READY", strikeCount: 0, toolErrorCount: 0, continuationCount: 0,
    maxContinuationTurns: 20, worktreePath: root, nativeSessionId: "thread",
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

describe("AdapterRegistry", () => {
  it("only accepts registered CLIs", () => {
    expect(registry.get("codex")).toBeInstanceOf(CodexAdapter);
    expect(registry.get("agy")).toBeInstanceOf(AgyAdapter);
    expect(registry.get("pi")).toBeInstanceOf(PiAdapter);
    expect(() => registry.get("claude-code")).toThrow(/Unknown/);
  });

  it.each(["codex", "agy", "pi"] as const)("builds %s spawn specs with environment overrides", cliType => {
    const adapter = registry.get(cliType);
    const spec = adapter.buildSpawnSpec({ ...profile, cliType }, member, env, options);
    expect(spec).toEqual({
      command: profile.binaryPath, cwd: root, env: { A: "1", B: "3", SWARM_CLI_TYPE: cliType },
      args: [
        ...({
          codex: ["--enable", "hooks", "--dangerously-bypass-hook-trust", "-C", root],
          agy: [], pi: ["-e", options.piHookTemplatePath],
        })[cliType],
        "--verbose",
      ],
    });
    expect(adapter.normalizeEvent({})).toBeNull();
    expect(() => adapter.buildSpawnSpec(profile, { ...member, worktreePath: null }, env)).toThrow(/worktree/);
    if (cliType !== "pi") {
      expect(() => adapter.buildWakeupCommand({ ...member, nativeSessionId: " " }, "msg")).toThrow(/nativeSessionId/);
    }
  });

  it("resolves the installed shim manifest independently of its build output", () => {
    const path = registry.get("codex").injectHooks(root);
    expect(readFileSync(path, "utf8")).toContain("/shim/dist/cli.js");
    expect(registry.get("pi").injectHooks(root)).toMatch(/\/shim\/templates\/swarm-pi-hook\.ts$/);
  });

  it("does not follow a symlinked hook file or directory", () => {
    const file = join(root, "preserve");
    writeFileSync(file, "original");
    mkdirSync(join(root, ".agents"));
    symlinkSync(file, join(root, ".agents/hooks.json"));
    symlinkSync(join(root, ".agents"), join(root, ".codex"));
    for (const cli of ["codex", "agy"]) {
      expect(() => registry.get(cli).injectHooks(root, options)).toThrow();
    }
    expect(readFileSync(file, "utf8")).toBe("original");
  });
});

describe("CodexAdapter", () => {
  const adapter = new CodexAdapter();
  it("writes each command in a hook group and queues on the native thread", () => {
    const hooksPath = adapter.injectHooks(root, options);
    const codexHome = getCodexHomeDir(root);
    expect(hooksPath).toBe(join(root, ".codex/hooks.json"));
    expect(readFileSync(join(codexHome, "hooks.json"), "utf8")).toBe(readFileSync(hooksPath, "utf8"));
    const config = readFileSync(join(codexHome, "config.toml"), "utf8");
    expect(config).toContain("[features]\nhooks = true");
    expect(config).toContain(`[projects.${JSON.stringify(realpathSync(root))}]\ntrust_level = "trusted"`);
    const hooks = [{ type: "command", command: 'node "/opt/swarm it/cli.js" hook codex' }];
    expect(JSON.parse(readFileSync(hooksPath, "utf8"))).toEqual({
      hooks: {
        SessionStart: [{ hooks }], UserPromptSubmit: [{ hooks }], Stop: [{ hooks }],
        PreToolUse: [{ matcher: "*", hooks }], PostToolUse: [{ matcher: "*", hooks }],
      },
    });
    expect(adapter.buildWakeupCommand(member, "go now")).toEqual({
      command: "codex", args: ["queue", "--thread", "thread", "--message", "go now", "--resume", "-C", root],
    });
  });

  it("uses a temporary home per canonical worktree unless the profile sets one", () => {
    vi.stubEnv("CODEX_HOME", "/host");
    const home = (p: AgentProfile) => buildMemberEnv(p, member.id, "token", "http://localhost", root, options).CODEX_HOME;
    const codexHome = getCodexHomeDir(root);
    expect(home(profile)).toBe(codexHome);
    expect(codexHome).toMatch(/\/swarm-it-codex-home\/[a-f0-9]{16}$/);
    const alias = join(sandbox, "alias");
    symlinkSync(root, alias);
    expect(getCodexHomeDir(alias)).toBe(codexHome);
    expect(getCodexHomeDir(join(sandbox, "other"))).not.toBe(codexHome);
    expect(home({ ...profile, env: { CODEX_HOME: "/custom" } })).toBe("/custom");
    expect(home({ ...profile, cliType: "agy" })).toBe("/host");
  });

  it("trusts both Git roots and keeps Codex credentials and runtime files outside the worktree", () => {
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["commit", "--allow-empty", "-qm", "base"]);
    const { worktreePath } = new WorktreeManager().createWorktree(root, "main", "team", "worker");
    mkdirSync(join(sandbox, "home/.codex"), { recursive: true });
    writeFileSync(join(sandbox, "home/.codex/auth.json"), '{"token":"test"}\n');
    adapter.injectHooks(worktreePath, options);
    const codexHome = getCodexHomeDir(worktreePath);
    expect(readdirSync(codexHome).sort()).toEqual(["auth.json", "config.toml", "hooks.json"]);
    const config = readFileSync(join(codexHome, "config.toml"), "utf8");
    for (const project of [worktreePath, root]) {
      expect(config).toContain(`[projects.${JSON.stringify(realpathSync(project))}]\ntrust_level = "trusted"`);
    }
    const auth = join(codexHome, "auth.json");
    expect(readFileSync(auth, "utf8")).toBe('{"token":"test"}\n');
    expect(statSync(auth).mode & 0o777).toBe(0o600);
    writeFileSync(join(codexHome, "logs_1.sqlite-wal"), "");
    writeFileSync(join(codexHome, "models_cache.json"), "{}");
    writeFileSync(auth, "{}");
    adapter.injectHooks(worktreePath, options);
    expect(readFileSync(auth, "utf8")).toBe("{}");
    expect(readdirSync(join(worktreePath, ".codex"))).toEqual(["hooks.json"]);
    expect(git(worktreePath, ["status", "--porcelain", "-uall"])).toBe("");
  });

  it("normalizes snake_case fields, including review-only and stop flags", () => {
    const normalize = (hook_event_name: string, extra = {}) =>
      adapter.normalizeEvent({ hook_event_name, session_id: "s", ...extra });
    expect(normalize("SessionStart", { transcript_path: "/log" })).toMatchObject({
      kind: "session_start", nativeSessionId: "s", transcriptPath: "/log", cliType: "codex",
    });
    expect(normalize("UserPromptSubmit", { turn_id: "t", prompt: "go" }))
      .toMatchObject({ kind: "turn_start", turnId: "t", prompt: "go" });
    const tool = { tool_name: "edit_file", tool_input: { path: "f" }, tool_use_id: "u" };
    for (const review_only of [true, false]) {
      expect(normalize("PreToolUse", { ...tool, review_only })).toMatchObject({
        kind: "pre_tool_use", toolName: "edit_file", toolInput: { path: "f" }, toolUseId: "u", reviewOnly: review_only,
      });
    }
    expect(normalize("PostToolUse", { ...tool, tool_response: "yes" }))
      .toMatchObject({ kind: "post_tool_use", toolResponse: "yes" });
    expect(normalize("Stop", { last_assistant_message: "done", stop_hook_active: false }))
      .toMatchObject({ kind: "stop", lastAssistantMessage: "done", stopHookActive: false });
    expect(normalize("SessionEnd", { reason: "bye" })).toMatchObject({ kind: "session_end", reason: "bye" });
    expect(normalize("Interrupt")).toMatchObject({ kind: "interrupt" });
  });
});

describe("AgyAdapter", () => {
  const adapter = new AgyAdapter();
  it("writes flat lifecycle handlers and nested tool matchers, then resumes a conversation", () => {
    adapter.injectHooks(root, options);
    const hooks = [{ type: "command", command: 'node "/opt/swarm it/cli.js" hook agy', timeout: 30 }];
    expect(JSON.parse(readFileSync(join(root, ".agents/hooks.json"), "utf8"))).toEqual({
      "swarm-it": {
        enabled: true, SessionStart: hooks, PreInvocation: hooks, Stop: [{ ...hooks[0], timeout: 60 }],
        PreToolUse: [{ matcher: "*", hooks }], PostToolUse: [{ matcher: "*", hooks }],
      },
    });
    expect(adapter.buildWakeupCommand(member, "go")).toEqual({
      command: "agy", args: ["--conversation", "thread", "-p", "go"],
    });
  });

  it("only starts a turn on invocation zero and maps nested tool calls", () => {
    const normalize = (hookEventName: string, extra = {}) =>
      adapter.normalizeEvent({ hookEventName, conversationId: "c", ...extra });
    expect(normalize("SessionStart")).toMatchObject({ kind: "session_start", nativeSessionId: "c" });
    expect(normalize("PreInvocation", { invocationNum: 0 })).toMatchObject({ kind: "turn_start", invocationNum: 0 });
    for (const invocationNum of [undefined, 1, 3, "0"]) {
      expect(normalize("PreInvocation", { invocationNum })).toBeNull();
    }
    const toolCall = { id: "u", name: "write_to_file", args: { TargetFile: "a" } };
    expect(normalize("PreToolUse", { toolCall })).toMatchObject({
      kind: "pre_tool_use", toolUseId: "u", toolName: toolCall.name, toolInput: toolCall.args,
    });
    expect(normalize("PostToolUse", { toolCall, error: "oops" }))
      .toMatchObject({ kind: "post_tool_use", toolUseId: "u", error: "oops" });
  });

  it("finds the latest assistant JSONL entry, tolerates partial logs and prefers explicit text", () => {
    const transcriptPath = join(root, "events.jsonl");
    const raw = {
      hookEventName: "Stop", transcriptPath, terminationReason: "limit", continuationActive: false, error: "timeout",
    };
    expect(adapter.normalizeEvent(raw)).toMatchObject({ kind: "stop", terminationReason: "limit" });
    writeFileSync(transcriptPath, [
      '{"role":"assistant","text":"first"}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"last"}]}}',
      '{"role":"user","content":"ignored"}', '{"partial"',
    ].join("\n"));
    expect(adapter.normalizeEvent(raw)).toMatchObject({
      kind: "stop", lastAssistantMessage: "last", terminationReason: "limit", continuationActive: false, error: "timeout",
    });
    expect(adapter.normalizeEvent({ ...raw, lastAssistantMessage: "provided" }))
      .toMatchObject({ lastAssistantMessage: "provided" });
  });
});

describe("PiAdapter", () => {
  const adapter = new PiAdapter();
  it("loads the extension for RPC and frames exactly one JSON line", () => {
    const message = 'go\n"now"';
    expect(adapter.buildWakeupCommand(member, message, options)).toEqual({
      command: "pi", args: ["--mode", "rpc", "-e", options.piHookTemplatePath],
      stdinPayload: JSON.stringify({ type: "prompt", message }) + "\n",
    });
  });

  it("normalizes shim events and extracts assistant text from message blocks", () => {
    const normalize = (hook_event_name: string, extra = {}) => adapter.normalizeEvent({ hook_event_name, ...extra });
    expect(normalize("session_start")).toMatchObject({ kind: "session_start" });
    expect(normalize("agent_start")).toMatchObject({ kind: "turn_start" });
    const tool = { toolName: "edit", toolCallId: "a", input: { path: "x" } };
    expect(normalize("tool_call", tool)).toMatchObject({
      kind: "pre_tool_use", toolUseId: "a", toolInput: tool.input, toolName: "edit",
    });
    expect(normalize("tool_result", { ...tool, content: "fail", isError: true }))
      .toMatchObject({ kind: "post_tool_use", toolResponse: "fail", error: "fail" });
    const messages = [{ role: "assistant", content: [{ type: "text", text: "ok" }] }];
    expect(normalize("agent_end", { messages })).toMatchObject({ kind: "stop", lastAssistantMessage: "ok" });
  });
});
