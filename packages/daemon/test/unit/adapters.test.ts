import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunMember } from "@swarm-it/protocol";
import {
  AdapterRegistry, AgyAdapter, CodexAdapter, DshAdapter, GenericAdapter, PiAdapter, type CliLaunchConfig,
} from "../../src/adapters/index.js";
import { buildMemberEnv } from "../../src/pty/supervisor.js";
import { git, WorktreeManager } from "../../src/worktree/manager.js";

const timestamps = { startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
const launchConfig: CliLaunchConfig = {
  cliType: "codex",
  binaryPath: "/bin/my-agent",
  args: ["--verbose"],
  env: { A: "1", B: "2" },
};
const env = { B: "3", SWARM_CLI_TYPE: "wrong" };
const options = { shimCliPath: "/opt/swarm it/cli.js", piHookTemplatePath: "/opt/swarm it/swarm-pi-hook.ts" };
const registry = new AdapterRegistry();
let member: RunMember;
let sandbox: string;
let root: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "swarm-hooks-"));
  vi.stubEnv("TMPDIR", sandbox);
  vi.stubEnv("HOME", join(sandbox, "home"));
  root = join(sandbox, "repo");
  mkdirSync(root);
  member = {
    ...timestamps,
    id: "m",
    runId: "r",
    name: "A",
    role: "WORKER",
    cliType: "codex",
    status: "ACTIVE",
    currentWork: "",
    tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
    turnCount: 0,
    toolCallCount: 0,
    errorCount: 0,
    worktreePath: root,
    nativeSessionId: "thread",
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

describe("AdapterRegistry", () => {
  it("registers codex, agy, dsh, pi, and generic CLIs", () => {
    expect(registry.get("codex")).toBeInstanceOf(CodexAdapter);
    expect(registry.get("agy")).toBeInstanceOf(AgyAdapter);
    expect(registry.get("dsh")).toBeInstanceOf(DshAdapter);
    expect(registry.get("pi")).toBeInstanceOf(PiAdapter);
    expect(registry.get("generic")).toBeInstanceOf(GenericAdapter);
    expect(() => registry.get("claude-code")).toThrow(/Unknown/);
  });

  it.each(["codex", "agy", "dsh", "pi", "generic"] as const)("builds %s spawn specs with environment overrides", cliType => {
    const adapter = registry.get(cliType);
    const spec = adapter.buildSpawnSpec({ ...launchConfig, cliType }, member, env, options);
    expect(spec).toEqual({
      command: launchConfig.binaryPath,
      cwd: root,
      env: { A: "1", B: "3", SWARM_CLI_TYPE: cliType },
      args: [
        ...({
          codex: [
            "--enable", "hooks", "--dangerously-bypass-hook-trust",
            "-c", `projects={ ${JSON.stringify(realpathSync(root))} = { trust_level = "trusted" } }`, "-C", root,
          ],
          agy: [],
          dsh: [],
          pi: ["-e", options.piHookTemplatePath],
          generic: [],
        })[cliType],
        "--verbose",
      ],
    });
    expect(adapter.normalizeEvent({})).toBeNull();
    expect(() => adapter.buildSpawnSpec(launchConfig, { ...member, worktreePath: null }, env)).toThrow(/worktree/);
    if (cliType !== "pi") {
      expect(() => adapter.buildWakeupCommand({ ...member, nativeSessionId: " " }, "msg")).toThrow(/nativeSessionId/);
    }
  });

  it("defaults binaryPath to cliType when omitted", () => {
    expect(registry.get("codex").buildSpawnSpec({ cliType: "codex" }, member, {}).command).toBe("codex");
    expect(registry.get("agy").buildSpawnSpec({ cliType: "agy" }, member, {}).command).toBe("agy");
    expect(registry.get("dsh").buildSpawnSpec({ cliType: "dsh" }, member, {}).command).toBe("dsh");
    expect(registry.get("pi").buildSpawnSpec({ cliType: "pi" }, member, {}).command).toBe("pi");
    expect(registry.get("generic").buildSpawnSpec({ cliType: "generic" }, member, {}).command).toBe("sh");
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

  it("writes only worktree hooks without copying credentials or creating a temporary home", () => {
    const before = readdirSync(sandbox, { recursive: true });
    const hooksPath = adapter.injectHooks(root, options);
    expect(hooksPath).toBe(join(root, ".codex/hooks.json"));
    expect(readdirSync(sandbox, { recursive: true }).sort()).toEqual([
      ...before, "repo/.codex", "repo/.codex/hooks.json",
    ].sort());
    const hooks = [{ type: "command", command: 'node "/opt/swarm it/cli.js" hook codex' }];
    expect(JSON.parse(readFileSync(hooksPath, "utf8"))).toEqual({
      hooks: {
        SessionStart: [{ hooks }],
        UserPromptSubmit: [{ hooks }],
        Stop: [{ hooks }],
        PreToolUse: [{ matcher: "*", hooks }],
        PostToolUse: [{ matcher: "*", hooks }],
      },
    });
  });

  it("inherits host CODEX_HOME and sets SWARM_RUN_ID in buildMemberEnv", () => {
    const home = (c: CliLaunchConfig) => buildMemberEnv(c, member, "token", "http://localhost", root, options).CODEX_HOME;
    vi.stubEnv("CODEX_HOME", undefined);
    expect(home(launchConfig)).toBeUndefined();
    vi.stubEnv("CODEX_HOME", "/host");
    expect(home(launchConfig)).toBe("/host");
    expect(home({ ...launchConfig, env: { CODEX_HOME: "/custom" } })).toBe("/custom");
    expect(buildMemberEnv(launchConfig, member, "token", "http://localhost:4318", root, options)).toMatchObject({
      SWARM_RUN_ID: "r",
      SWARM_MEMBER_ID: "m",
      SWARM_TOKEN: "token",
      SWARM_DAEMON_URL: "http://localhost:4318",
      SWARM_WEBHOOK_URL: "http://localhost:4318/api/webhooks/lifecycle/m",
      SWARM_CLI_TYPE: "codex",
    });
  });

  it("keeps a linked worktree clean, writes hooks to worktree and parent repo, and trusts both Git roots", () => {
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["commit", "--allow-empty", "-qm", "base"]);
    const { worktreePath } = new WorktreeManager().createWorktree(root, "main", "team", "worker");
    const hooksPath = adapter.injectHooks(worktreePath, options);
    expect(hooksPath).toBe(join(worktreePath, ".codex/hooks.json"));
    expect(readdirSync(join(worktreePath, ".codex"))).toEqual(["hooks.json"]);
    expect(readdirSync(join(root, ".codex"))).toEqual(["hooks.json"]);
    expect(readFileSync(join(root, ".codex/hooks.json"), "utf8")).toBe(readFileSync(hooksPath, "utf8"));
    expect(git(worktreePath, ["status", "--porcelain", "-uall"])).toBe("");
    expect(git(root, ["status", "--porcelain", "-uall"])).toBe("");
    const spec = adapter.buildSpawnSpec(
      { ...launchConfig, args: ["exec", "--skip-git-repo-check"] }, { ...member, worktreePath }, env,
    );
    expect(spec.args).toEqual([
      "--enable", "hooks", "--dangerously-bypass-hook-trust",
      "-c", `projects={ ${JSON.stringify(realpathSync(worktreePath))} = { trust_level = "trusted" }, ${JSON.stringify(realpathSync(root))} = { trust_level = "trusted" } }`,
      "-C", worktreePath, "exec", "--skip-git-repo-check",
    ]);
  });

  it("queues on the native thread without a config and supports interactive & exec resume", () => {
    expect(adapter.buildWakeupCommand(member, "go now")).toEqual({
      command: "codex", args: ["queue", "--thread", "thread", "--message", "go now", "--resume", "-C", root],
    });

    const interactive: CliLaunchConfig = { ...launchConfig, args: ["--no-alt-screen", "resume"] };
    const trust = `projects={ ${JSON.stringify(realpathSync(root))} = { trust_level = "trusted" } }`;
    expect(adapter.buildWakeupCommand(member, "go now", options, interactive)).toEqual({
      command: launchConfig.binaryPath,
      args: [
        "--enable", "hooks", "--dangerously-bypass-hook-trust",
        "-c", trust, "-C", root, "--no-alt-screen", "resume", "thread", "go now",
      ],
    });

    const execArgs = [
      "exec", "resume", "--dangerously-bypass-approvals-and-sandbox", "--ephemeral",
      "--trust", "--skip-git-repo-check", "--worktree", "--approve-for-me",
      "-s", "workspace-write", "--sandbox=read-only", "--sandbox", "read-only", "-s=workspace-write",
      "--color", "never", "--color=always", "-m", "gpt-5",
    ];
    expect(adapter.buildWakeupCommand(member, "-dash-prompt", options, { ...launchConfig, args: execArgs })).toEqual({
      command: launchConfig.binaryPath,
      args: [
        "--enable", "hooks", "--dangerously-bypass-hook-trust",
        "-c", trust, "-C", root, "exec", "resume", "--dangerously-bypass-approvals-and-sandbox", "-m", "gpt-5", "--", "thread", "-dash-prompt",
      ],
    });
  });

  it("normalizes snake_case fields and extracts tokenUsage, currentWork, and progress", () => {
    const normalize = (hook_event_name: string, extra = {}) =>
      adapter.normalizeEvent({ hook_event_name, session_id: "s", ...extra });
    expect(normalize("SessionStart", { transcript_path: "/log", model: "gpt-5.4" })).toMatchObject({
      kind: "session_start", nativeSessionId: "s", transcriptPath: "/log", cliType: "codex", model: "gpt-5.4",
    });
    expect(normalize("UserPromptSubmit", {
      turn_id: "t",
      prompt: "Analyze daemon routes",
      usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 50, mode: "cumulative" },
      progress: { completed: 1, total: 4 },
    })).toMatchObject({
      kind: "turn_start",
      turnId: "t",
      prompt: "Analyze daemon routes",
      currentWork: "Analyze daemon routes",
      tokenUsage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 50, mode: "cumulative" },
      progress: { completed: 1, total: 4 },
    });
    const tool = { tool_name: "edit_file", tool_input: { path: "src/a.ts" }, tool_use_id: "u" };
    expect(normalize("PreToolUse", { ...tool, review_only: true })).toMatchObject({
      kind: "pre_tool_use",
      toolName: "edit_file",
      toolInput: { path: "src/a.ts" },
      toolUseId: "u",
      reviewOnly: true,
      currentWork: "Running edit_file: src/a.ts",
    });
    expect(normalize("PostToolUse", { ...tool, tool_response: "yes" }))
      .toMatchObject({ kind: "post_tool_use", toolResponse: "yes" });
    expect(normalize("Stop", { last_assistant_message: "done", stop_hook_active: false }))
      .toMatchObject({ kind: "stop", lastAssistantMessage: "done", currentWork: "done", stopHookActive: false });
    expect(normalize("SessionEnd", { reason: "bye" })).toMatchObject({ kind: "session_end", reason: "bye" });
    expect(normalize("Interrupt")).toMatchObject({ kind: "interrupt" });

    // Parses real Codex transcript_path JSONL token_count & model when hook stdin omits usage
    const transcriptFile = join(root, "rollout.jsonl");
    writeFileSync(transcriptFile, [
      JSON.stringify({ type: "token_usage_record", payload: { model: "gpt-6.3-astra" } }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 15022,
              cached_input_tokens: 11136,
              cache_write_input_tokens: 0,
              output_tokens: 5,
              total_tokens: 15027,
            },
          },
        },
      }),
    ].join("\n"));
    expect(normalize("Stop", { transcript_path: transcriptFile, last_assistant_message: "Hello!" })).toMatchObject({
      kind: "stop",
      model: "gpt-6.3-astra",
      lastAssistantMessage: "Hello!",
      tokenUsage: {
        inputTokens: 3886,
        cacheReadTokens: 11136,
        cacheWriteTokens: 0,
        outputTokens: 5,
        totalTokens: 15027,
        mode: "cumulative",
      },
    });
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
    expect(adapter.buildWakeupCommand(member, "resume-turn", options, {
      cliType: "agy",
      binaryPath: "/usr/local/bin/agy",
      args: ["--no-server", "--dangerously-skip-permissions", "--mode", "auto", "--new-project"],
    })).toEqual({
      command: "/usr/local/bin/agy",
      args: ["--no-server", "--dangerously-skip-permissions", "--mode", "auto", "--conversation", "thread", "-p", "resume-turn"],
    });
  });

  it("only starts a turn on invocation zero, extracts telemetry, and reads JSONL assistant messages", () => {
    const normalize = (hookEventName: string, extra = {}) =>
      adapter.normalizeEvent({ hookEventName, conversationId: "c", ...extra });
    expect(normalize("SessionStart")).toMatchObject({ kind: "session_start", nativeSessionId: "c" });
    expect(normalize("PreInvocation", { invocationNum: 0, prompt: "Inspect UI" }))
      .toMatchObject({ kind: "turn_start", invocationNum: 0, currentWork: "Inspect UI" });
    for (const invocationNum of [undefined, 1, 3, "0"]) {
      expect(normalize("PreInvocation", { invocationNum })).toBeNull();
    }
    const toolCall = { id: "u", name: "write_to_file", args: { TargetFile: "a.ts" } };
    expect(normalize("PreToolUse", { toolCall })).toMatchObject({
      kind: "pre_tool_use", toolUseId: "u", toolName: "write_to_file", currentWork: "Running write_to_file: a.ts",
    });
    expect(normalize("PostToolUse", {
      toolCall,
      error: "oops",
      token_usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    })).toMatchObject({
      kind: "post_tool_use", toolUseId: "u", error: "oops", tokenUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });

    const transcriptPath = join(root, "events.jsonl");
    writeFileSync(transcriptPath, [
      '{"role":"assistant","text":"first"}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"last"}]}}',
      '{"partial"',
    ].join("\n"));
    expect(normalize("Stop", { transcriptPath })).toMatchObject({
      kind: "stop", lastAssistantMessage: "last", currentWork: "last",
    });
  });
});

describe("PiAdapter & GenericAdapter", () => {
  const pi = new PiAdapter();
  const generic = new GenericAdapter();

  it("loads Pi extension for RPC and normalizes Pi telemetry", () => {
    const message = 'go\n"now"';
    expect(pi.buildWakeupCommand(member, message, options)).toEqual({
      command: "pi", args: ["--mode", "rpc", "-e", options.piHookTemplatePath],
      stdinPayload: JSON.stringify({ type: "prompt", message }) + "\n",
    });
    expect(pi.buildWakeupCommand(member, "follow-up", options, {
      cliType: "pi",
      binaryPath: "/opt/homebrew/bin/pi",
      args: ["-p", "--session-id", "thread"],
    })).toEqual({
      command: "/opt/homebrew/bin/pi",
      args: ["-e", options.piHookTemplatePath, "-p", "--session-id", "thread", "follow-up"],
    });
    const messages = [{ role: "assistant", content: [{ type: "text", text: "ok" }] }];
    expect(pi.normalizeEvent({
      hook_event_name: "agent_end",
      messages,
      metrics: { tokens: { inputTokens: 40, outputTokens: 20 } },
    })).toMatchObject({
      kind: "stop",
      lastAssistantMessage: "ok",
      currentWork: "ok",
      tokenUsage: { inputTokens: 40, outputTokens: 20 },
    });
  });

  it("normalizes generic standard payloads with usage, currentWork, and progress", () => {
    expect(generic.normalizeEvent({
      kind: "pre_tool_use",
      nativeSessionId: "g-1",
      toolName: "run_command",
      toolInput: { command: "pnpm test" },
      usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600, mode: "delta" },
      progress: { progressPct: 45 },
    })).toMatchObject({
      kind: "pre_tool_use",
      cliType: "generic",
      nativeSessionId: "g-1",
      toolName: "run_command",
      currentWork: "Running run_command: pnpm test",
      tokenUsage: { inputTokens: 500, outputTokens: 100, totalTokens: 600, mode: "delta" },
      progress: { progressPct: 45 },
    });
  });

  it("configures DshAdapter hooks, linked-worktree git --add-dir, wakeup resume, and event normalization", () => {
    const dsh = new DshAdapter();
    const hooksPath = dsh.injectHooks(root, options);
    expect(hooksPath).toBe(join(root, ".codex/hooks.json"));
    expect(readFileSync(hooksPath, "utf8")).toContain("hook dsh");

    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["commit", "--allow-empty", "-qm", "base"]);
    const { worktreePath } = new WorktreeManager().createWorktree(root, "main", "team", "dsh-worker");
    const spec = dsh.buildSpawnSpec(
      { cliType: "dsh", args: ["--profile", "headless", "--permission-mode", "workspace-write"] },
      { ...member, worktreePath },
      {},
    );
    expect(spec.args).toContain("--add-dir");
    expect(spec.args).toContain(join(realpathSync(root), ".git"));

    expect(dsh.buildWakeupCommand(member, "continue task")).toEqual({
      command: "dsh",
      args: ["--profile", "headless", "--session-id", "thread", "continue task"],
    });
    expect(
      dsh.normalizeEvent({
        hook_event_name: "PreToolUse",
        session_id: "dsh-sess-1",
        tool_name: "str_replace_editor",
        tool_input: { path: "src/index.ts" },
      }),
    ).toMatchObject({
      cliType: "dsh",
      kind: "pre_tool_use",
      nativeSessionId: "dsh-sess-1",
      toolName: "str_replace_editor",
      currentWork: "Running str_replace_editor: src/index.ts",
    });
  });
});
