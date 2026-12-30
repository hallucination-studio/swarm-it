import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  assertAllowedCliModel,
  classifyDomain,
  evaluateGateZero,
  isAllowedModelForCli,
  rankProfilesForTask,
  resolveSafeAgyModel,
} from "../../src/router/index.js";
import { planParallelRepairSlices } from "../../src/frontier/repair-planner.js";
import { codexStub, fixture } from "./fixture.js";

describe("v2.1 Adaptive Bandit Router, Gate 0, AGY Official-Gemini Guard & Speculative Hedging", () => {
  it("strictly forbids all Claude/Anthropic models on agy while allowing official Google Gemini models", async () => {
    expect(isAllowedModelForCli("agy", "claude-sonnet-5-5-high")).toBe(false);
    expect(isAllowedModelForCli("agy", "claude-opus-5-5-medium")).toBe(false);
    expect(isAllowedModelForCli("agy", "anthropic/claude-3.7-sonnet")).toBe(false);
    expect(isAllowedModelForCli("agy", "gpt-5.4")).toBe(false);

    expect(isAllowedModelForCli("agy", "gemini-4-hydrogen-medium")).toBe(true);
    expect(isAllowedModelForCli("agy", "gemini-4-neon-high")).toBe(true);
    expect(isAllowedModelForCli("agy", "gemini-helium-medium")).toBe(true);

    expect(() => assertAllowedCliModel("agy", "claude-opus-5-5-high")).toThrow(/only permits official Google Gemini/i);
    expect(resolveSafeAgyModel(null, "medium")).toBe("gemini-4-hydrogen-medium");
    expect(resolveSafeAgyModel(null, "high")).toBe("gemini-4-neon-high");

    const stub = codexStub();
    const { api, cwd } = fixture(
      { binaryResolver: cli => (cli === "agy" || cli === "codex" ? stub : null) },
      true,
    );

    // Rejects POST /api/runs with agy claude-* profile (HTTP 400)
    await api(
      "POST",
      "/runs",
      {
        requirement: "Build UI widget",
        repoPath: cwd,
        cliType: "agy",
        profiles: [
          {
            id: "agy:claude-sonnet-5-5-high:high",
            cliType: "agy",
            model: "claude-sonnet-5-5-high",
            effort: "high",
          },
        ],
      },
      400,
    );

    // Rejects POST /api/router/calibrate with agy claude-* profile (HTTP 400)
    await api(
      "POST",
      "/router/calibrate",
      {
        profiles: [
          {
            id: "agy:claude-opus-5-5-low:low",
            cliType: "agy",
            model: "claude-opus-5-5-low",
            effort: "low",
          },
        ],
      },
      400,
    );
  });

  it("classifies domains deterministically and triages Gate 0 single-direct vs multi-dimensional team runs", () => {
    expect(
      classifyDomain({
        title: "Build dashboard modal",
        allowedPaths: ["src/components/Modal.tsx", "src/styles/app.css"],
      }),
    ).toBe("frontend-ui");
    expect(
      classifyDomain({
        title: "Database ledger migration",
        allowedPaths: ["server/db/schema.sql", "server/api/routes.ts"],
      }),
    ).toBe("backend-systems");
    expect(
      classifyDomain({
        title: "Fix race condition bug when cache expires",
        prompt: "Failing test traceback in session cache",
      }),
    ).toBe("repo-debug");

    const smallDecision = evaluateGateZero({
      requirement: "Add a helper function clamp(x, min, max) in math.ts",
      setupMedianSec: 25,
    });
    expect(smallDecision.action).toBe("SINGLE_DIRECT");

    const fullstackDecision = evaluateGateZero({
      requirement:
        "Build a full-stack ERP web application with React UI dashboard, form validation, SQLite database schema, and REST API CRUD endpoints verified by Playwright.",
      setupMedianSec: 25,
    });
    expect(fullstackDecision.action).toBe("TEAM_AND");

    // Large >=30-file multi-module skeleton repo (like Commit0) routes to TEAM_AND rather than single-bugfix TEAM_OR
    const skeletonDir = mkdtempSync(join(tmpdir(), "swarm-gate0-skeleton-"));
    onTestFinished(() => rmSync(skeletonDir, { recursive: true, force: true }));
    for (let i = 0; i < 34; i++) {
      writeFileSync(
        join(skeletonDir, `mod_${i}.py`),
        "def fn_a():\n    pass\n\ndef fn_b():\n    pass\n\ndef fn_c():\n    pass\n",
        "utf8",
      );
    }
    const commit0Decision = evaluateGateZero({
      requirement: "Implement all functions and classes across the library to pass the unit test suite.",
      repoPath: skeletonDir,
      setupMedianSec: 25,
    });
    expect(commit0Decision.action).toBe("TEAM_AND");
  });

  it("ranks fast passing profiles above slow/weak profiles via quality-per-second Bandit utility", () => {
    const profiles = [
      {
        id: "agy:gemini-4-carbon-high:high",
        cliType: "agy" as const,
        model: "gemini-4-carbon-high",
        effort: "high" as const,
        enabled: true,
        costWeight: 1.5,
      },
      {
        id: "agy:gemini-4-hydrogen-medium:medium",
        cliType: "agy" as const,
        model: "gemini-4-hydrogen-medium",
        effort: "medium" as const,
        enabled: true,
        costWeight: 0.8,
      },
      {
        id: "pi:openai/gpt-6.2-sol:medium",
        cliType: "pi" as const,
        model: "openai/gpt-6.2-sol",
        effort: "medium" as const,
        enabled: true,
        costWeight: 1.0,
      },
    ];
    const now = new Date().toISOString();
    const stats = [
      {
        profileId: "agy:gemini-4-carbon-high:high",
        cliType: "agy" as const,
        model: "gemini-4-carbon-high",
        effort: "high" as const,
        domain: "frontend-ui" as const,
        alpha: 2.0,
        beta: 2.5,
        passRate: 0.44,
        medianDurationMs: 185_000,
        timeoutCount: 1,
        sampleCount: 3,
        updatedAt: now,
      },
      {
        profileId: "agy:gemini-4-hydrogen-medium:medium",
        cliType: "agy" as const,
        model: "gemini-4-hydrogen-medium",
        effort: "medium" as const,
        domain: "frontend-ui" as const,
        alpha: 5.0,
        beta: 1.0,
        passRate: 0.83,
        medianDurationMs: 11_000,
        timeoutCount: 0,
        sampleCount: 4,
        updatedAt: now,
      },
      {
        profileId: "pi:openai/gpt-6.2-sol:medium",
        cliType: "pi" as const,
        model: "openai/gpt-6.2-sol",
        effort: "medium" as const,
        domain: "frontend-ui" as const,
        alpha: 4.0,
        beta: 1.0,
        passRate: 0.8,
        medianDurationMs: 24_000,
        timeoutCount: 0,
        sampleCount: 3,
        updatedAt: now,
      },
    ];

    const ranked = rankProfilesForTask({
      profiles,
      stats,
      domain: "frontend-ui",
      pulseKind: "IMPLEMENT",
      targetEffort: "medium",
      deterministic: true,
    });

    expect(ranked[0]!.profile.id).toBe("agy:gemini-4-hydrogen-medium:medium");
    expect(ranked[2]!.profile.id).toBe("agy:gemini-4-carbon-high:high");
    expect(ranked[0]!.utility).toBeGreaterThan(ranked[2]!.utility * 10);
  });

  it("spawns a speculative hedged shadow pulse on an idle fast CLI to preempt a slow straggler", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "swarm-hedge-bins-"));
    onTestFinished(() => rmSync(binDir, { recursive: true, force: true }));
    const slowBin = join(binDir, "slow-agy.sh");
    const fastBin = join(binDir, "fast-pi.sh");

    // Slow worker hangs for 8 seconds without writing output
    writeFileSync(slowBin, "#!/bin/sh\nsleep 8\n", "utf8");
    chmodSync(slowBin, 0o755);

    // Fast hedged shadow worker immediately writes hedged.txt and exits 0!
    writeFileSync(
      fastBin,
      '#!/bin/sh\nprintf "hedged-ok\\n" > hedged.txt\nexit 0\n',
      "utf8",
    );
    chmodSync(fastBin, 0o755);

    const { api, daemon, cwd } = fixture(
      {
        hedgeDelayMs: 250,
        binaryResolver: cli => {
          if (cli === "agy") return slowBin;
          if (cli === "pi") return fastBin;
          return null;
        },
      },
      true,
    );

    // Seed stats so slow-agy initially starts first, then stalls past hedgeDelayMs=250ms,
    // causing idle fast-pi to steal/hedge the slice and win the deterministic Oracle!
    daemon.db.upsertCapabilityStat({
      profileId: "agy:gemini-4-carbon-high:medium",
      cliType: "agy",
      model: "gemini-4-carbon-high",
      effort: "medium",
      domain: "general",
      alpha: 5,
      beta: 1,
      passRate: 0.83,
      medianDurationMs: 10_000,
      timeoutCount: 0,
      sampleCount: 4,
    });
    daemon.db.upsertCapabilityStat({
      profileId: "pi:openai/gpt-6.2-sol:medium",
      cliType: "pi",
      model: "openai/gpt-6.2-sol",
      effort: "medium",
      domain: "general",
      alpha: 4,
      beta: 1,
      passRate: 0.8,
      medianDurationMs: 12_000,
      timeoutCount: 0,
      sampleCount: 3,
    });

    const created = await api(
      "POST",
      "/runs",
      {
        requirement: "Create hedged.txt cleanly",
        repoPath: cwd,
        cliType: "agy",
        mode: "DIRECT_LEAF",
        maxConcurrency: 2,
        enableHedging: true,
        verifyCommand: "test -f hedged.txt",
        profiles: [
          {
            id: "agy:gemini-4-carbon-high:medium",
            cliType: "agy",
            model: "gemini-4-carbon-high",
            effort: "medium",
          },
          {
            id: "pi:openai/gpt-6.2-sol:medium",
            cliType: "pi",
            model: "openai/gpt-6.2-sol",
            effort: "medium",
          },
        ],
      },
      201,
    );

    const runId = created.run.id as string;

    await expect
      .poll(async () => (await api("GET", `/runs/${runId}`)).run.status, {
        timeout: 6000,
      })
      .toBe("COMPLETED");

    const detail = await api("GET", `/runs/${runId}`);
    expect(detail.run.hedgedPulseCount).toBe(1);
    const shadowMember = detail.members.find(
      (m: { hedgedFromMemberId?: string | null }) => Boolean(m.hedgedFromMemberId),
    );
    expect(shadowMember).toBeTruthy();
    expect(shadowMember.cliType).toBe("pi");
  }, 12_000);

  it("spreads parallel IMPLEMENT slices across distinct healthy CLI families via activeCountByCli", () => {
    const profiles = [
      { id: "pi:m1:medium", cliType: "pi" as const, model: "m1", effort: "medium" as const, enabled: true, costWeight: 1 },
      { id: "pi:m2:medium", cliType: "pi" as const, model: "m2", effort: "medium" as const, enabled: true, costWeight: 1 },
      { id: "codex:c1:medium", cliType: "codex" as const, model: "c1", effort: "medium" as const, enabled: true, costWeight: 1 },
    ];
    const now = new Date().toISOString();
    const stats = [
      { profileId: "pi:m1:medium", cliType: "pi" as const, model: "m1", effort: "medium" as const, domain: "general" as const, alpha: 4, beta: 1, passRate: 0.8, medianDurationMs: 12_000, timeoutCount: 0, sampleCount: 3, updatedAt: now },
      { profileId: "pi:m2:medium", cliType: "pi" as const, model: "m2", effort: "medium" as const, domain: "general" as const, alpha: 4, beta: 1, passRate: 0.8, medianDurationMs: 14_000, timeoutCount: 0, sampleCount: 3, updatedAt: now },
      { profileId: "codex:c1:medium", cliType: "codex" as const, model: "c1", effort: "medium" as const, domain: "general" as const, alpha: 4, beta: 1, passRate: 0.8, medianDurationMs: 20_000, timeoutCount: 0, sampleCount: 3, updatedAt: now },
    ];

    const ranked = rankProfilesForTask({
      profiles,
      stats,
      domain: "general",
      pulseKind: "IMPLEMENT",
      targetEffort: "medium",
      activeCountByProfile: new Map([["pi:m1:medium", 1]]),
      activeCountByCli: new Map([["pi", 2]]),
      deterministic: true,
    });
    expect(ranked[0]!.profile.cliType).toBe("codex");
  });

  it("plans disjoint parallel repair slices from multi-suite pytest failures", () => {
    const repo = mkdtempSync(join(tmpdir(), "swarm-repair-plan-"));
    onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
    mkdirSync(join(repo, "pkg/integration"), { recursive: true });
    writeFileSync(join(repo, "pkg/conn.py"), "class Conn: pass\n");
    writeFileSync(join(repo, "pkg/records.py"), "class Records: pass\n");
    writeFileSync(join(repo, "pkg/integration/async_mix.py"), "class AsyncMix: pass\n");

    const oracleOutput = [
      "FAILED unit_tests/test_pkg_conn.py::TestConn::test_handshake - AssertionError",
      "FAILED unit_tests/test_pkg_records.py::TestRec::test_aead - ValueError",
      "FAILED unit_tests/test_pkg_integration_async_mix.py::TestMix::test_send - AttributeError",
    ].join("\n");

    const slices = planParallelRepairSlices({
      worktreePath: repo,
      oracleOutput,
      verifyCommand: "PYTHONPATH=. /opt/venv/bin/pytest --timeout=2 unit_tests/ -q --tb=line",
      maxSlices: 3,
    });

    expect(slices).toHaveLength(3);
    const allAllowed = slices.flatMap(s => s.allowedPaths);
    expect(new Set(allAllowed).size).toBe(3);
    expect(allAllowed).toEqual(
      expect.arrayContaining(["pkg/conn.py", "pkg/records.py", "pkg/integration/async_mix.py"]),
    );
    expect(slices.every(s => s.verifyCommand === null)).toBe(true);
  });

  it("never lets an exiting IMPLEMENT pulse prematurely complete a parent node after sub-fission", async () => {
    const stub = codexStub();
    const { daemon, api, cwd } = fixture(
      { binaryResolver: cli => (cli === "codex" ? stub : null) },
      true,
    );

    const created = await api(
      "POST",
      "/runs",
      {
        requirement: "Implement multi-file subsystem",
        repoPath: cwd,
        cliType: "codex",
        mode: "DIRECT_LEAF",
        maxConcurrency: 2,
      },
      201,
    );
    const runId = created.run.id as string;
    const rootId = created.rootNode.id as string;
    const leadId = created.leadMember.id as string;

    // Lead IMPLEMENT pulse delegates via `swarm-it fission` into 2 child slices
    await api("POST", `/runs/${runId}/nodes/${rootId}/fission`, {
      memberId: leadId,
      interfaceSpec: "export interface Mod {}",
      slices: [
        { key: "a", title: "Slice A", prompt: "Write a.ts", allowedPaths: ["a.ts"], dependsOn: [] },
        { key: "b", title: "Slice B", prompt: "Write b.ts", allowedPaths: ["b.ts"], dependsOn: [] },
      ],
    });

    // Now simulate the lead IMPLEMENT pulse process exiting 0 right after calling fission
    await daemon.scheduler.handlePulseExit(runId, leadId, 0);

    const rootAfterExit = daemon.db.getNode(rootId)!;
    expect(rootAfterExit.kind).toBe("AND");
    expect(rootAfterExit.status).toBe("RUNNING");
    expect(daemon.db.getRun(runId)?.status).toBe("RUNNING");

    // Late deliver call from that same IMPLEMENT pulse must also be rejected
    const lateDeliver = await api("POST", `/runs/${runId}/nodes/${rootId}/deliver`, {
      memberId: leadId,
      summary: "Late exit summary",
    });
    expect(lateDeliver.accepted).toBe(false);
    expect(daemon.db.getNode(rootId)?.status).toBe("RUNNING");
  }, 15_000);
});
