import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codexStub, fixture } from "./fixture.js";

describe("AND-OR Frontier Engine, Deterministic Oracle, Hierarchical Merge & Loop Circuit Breaker", () => {
  it("runs full OR tournament -> adjudication & falsification ledger -> AND wave fission -> external Oracle gate -> hierarchical Git merge -> workspace apply", async () => {
    const stub = codexStub();
    const { api, cwd } = fixture(
      { binaryResolver: cli => (cli === "codex" ? stub : null) },
      true,
    );

    // 1. Start root EXPLORE_OR brainstorm with 3 contenders and human adjudication checkpoint
    const created = await api("POST", "/runs", {
      requirement: "Design and build a decoupled sharded key-value store",
      repoPath: cwd,
      cliType: "codex",
      mode: "EXPLORE_OR",
      candidateCount: 3,
      maxConcurrency: 4,
      requireHumanApproval: true,
      verifyCommand: "test -f src/types.ts && test -f src/store.ts",
    }, 201);

    const runId = created.run.id as string;
    const rootId = created.rootNode.id as string;

    let detail = await api("GET", `/runs/${runId}`);
    expect(detail.members).toHaveLength(3);
    const [m1, m2, m3] = detail.members;
    expect(new Set([m1.worktreePath, m2.worktreePath, m3.worktreePath]).size).toBe(3);

    // Contender 2 writes a real PoC spike file in its isolated worktree
    mkdirSync(join(m2.worktreePath, "spike"), { recursive: true });
    writeFileSync(join(m2.worktreePath, "spike/bench.txt"), "throughput=120k ops/s\n");

    // 2. All 3 OR contenders submit distinct proposals
    const p1 = await api("POST", `/runs/${runId}/nodes/${rootId}/proposals`, {
      memberId: m1.id,
      title: "Global Singleton Lock Store",
      summary: "Single mutex guarding all reads and writes",
      couplingScore: 3.0,
    });
    const p2 = await api("POST", `/runs/${runId}/nodes/${rootId}/proposals`, {
      memberId: m2.id,
      title: "Contract-First Sharded Store",
      summary: "Zero shared mutable state between shard types and storage engine",
      contractSpec: "export interface ShardStore { put(k: string, v: string): void; }",
      verifyCommand: "test -f src/types.ts && test -f src/store.ts",
      couplingScore: 9.5,
      proposedSlices: [
        {
          key: "types",
          title: "Freeze Shard Types",
          prompt: "Create src/types.ts",
          allowedPaths: ["src/types.ts"],
          verifyCommand: "test -f src/types.ts",
          dependsOn: [],
        },
        {
          key: "store",
          title: "Implement Sharded Store",
          prompt: "Create src/store.ts importing src/types.ts",
          allowedPaths: ["src/store.ts"],
          verifyCommand: "test -f src/types.ts && test -f src/store.ts",
          dependsOn: ["types"],
        },
      ],
    });
    const p3 = await api("POST", `/runs/${runId}/nodes/${rootId}/proposals`, {
      memberId: m3.id,
      title: "External Redis Wrapper",
      summary: "Requires external Redis daemon",
      couplingScore: 5.5,
    });

    expect(p2.proposal.changedFiles).toContain("spike/bench.txt");

    // Terminate the 3 stub explorer processes so OR exploration settles into AWAITING_HUMAN
    for (const m of [m1, m2, m3]) {
      await api("POST", `/members/${m.id}/kill`);
    }
    await expect.poll(async () => (await api("GET", `/runs/${runId}`)).run.status).toBe("AWAITING_HUMAN");

    // 3. Adjudicate Proposal 2 as Winner -> Archives Proposals 1 & 3 into Falsification Ledger and spawns Wave 1 + Wave 2 AND slices!
    const adj = await api("POST", `/runs/${runId}/nodes/${rootId}/adjudicate`, {
      winningProposalId: p2.proposal.id,
      rationale: "Highest decoupling score (9.5/10) with verified spike artifact and clean wave split.",
      critiques: [
        { proposalId: p1.proposal.id, score: 25, critique: "Global mutex bottlenecks above 4 concurrent writers." },
        { proposalId: p2.proposal.id, score: 94, critique: "Cleanest orthogonal module boundary." },
        { proposalId: p3.proposal.id, score: 40, critique: "Violates embedded zero-dependency requirement." },
      ],
    });

    expect(adj.recordedLedger).toHaveLength(2);
    expect(adj.spawnedChildren).toHaveLength(2);
    const typesSlice = adj.spawnedChildren.find((n: { title: string }) => n.title === "Freeze Shard Types");
    const storeSlice = adj.spawnedChildren.find((n: { title: string }) => n.title === "Implement Sharded Store");
    expect(typesSlice.status).toBe("READY");
    expect(storeSlice.status).toBe("PENDING");

    // Wait for Wave 1 `types` builder pulse to launch
    await expect.poll(async () => {
      const d = await api("GET", `/runs/${runId}`);
      return d.members.find((m: { nodeId: string; pulseKind: string }) => m.nodeId === typesSlice.id && m.pulseKind === "IMPLEMENT");
    }).toBeTruthy();

    detail = await api("GET", `/runs/${runId}`);
    const typesBuilder = detail.members.find((m: { nodeId: string }) => m.nodeId === typesSlice.id)!;

    // 4. Wave 1 builder writes src/types.ts and delivers -> External Oracle verifies `test -f src/types.ts`!
    mkdirSync(join(typesBuilder.worktreePath, "src"), { recursive: true });
    writeFileSync(join(typesBuilder.worktreePath, "src/types.ts"), "export interface ShardStore { put(k: string, v: string): void; }\n");
    const typesDelivery = await api("POST", `/runs/${runId}/nodes/${typesSlice.id}/deliver`, {
      memberId: typesBuilder.id,
      summary: "Created frozen ShardStore interface in src/types.ts",
    });
    expect(typesDelivery.accepted).toBe(true);
    await api("POST", `/members/${typesBuilder.id}/kill`);

    // 5. Wave 2 `store` slice automatically unblocks (PENDING -> RUNNING) on a worktree ALREADY containing merged Wave 1 `src/types.ts`!
    await expect.poll(async () => {
      const d = await api("GET", `/runs/${runId}`);
      return d.members.find((m: { nodeId: string; pulseKind: string }) => m.nodeId === storeSlice.id && m.pulseKind === "IMPLEMENT");
    }).toBeTruthy();

    detail = await api("GET", `/runs/${runId}`);
    const storeBuilder = detail.members.find((m: { nodeId: string }) => m.nodeId === storeSlice.id)!;
    expect(existsSync(join(storeBuilder.worktreePath, "src/types.ts"))).toBe(true);

    // 5a. Premature delivery WITHOUT src/store.ts is REJECTED by the external Daemon Oracle!
    const rejected = await api("POST", `/runs/${runId}/nodes/${storeSlice.id}/deliver`, {
      memberId: storeBuilder.id,
      summary: "Claiming completion without writing src/store.ts",
    });
    expect(rejected.accepted).toBe(false);
    expect(rejected.oracle.passed).toBe(false);
    expect(rejected.ledgerEntry.source).toBe("ORACLE_FAILURE");

    // 5b. Out-of-scope file modification is ALSO REJECTED by Contract Scope Audit!
    writeFileSync(join(storeBuilder.worktreePath, "src/unauthorized.ts"), "export const hack = true;\n");
    writeFileSync(join(storeBuilder.worktreePath, "src/store.ts"), "export class MemoryShardStore {}\n");
    const scopeRejected = await api("POST", `/runs/${runId}/nodes/${storeSlice.id}/deliver`, {
      memberId: storeBuilder.id,
      summary: "Touched unauthorized file",
    });
    expect(scopeRejected.accepted).toBe(false);
    expect(scopeRejected.oracle.violatedPaths).toContain("src/unauthorized.ts");

    // Clean out-of-scope file and deliver properly
    unlinkSync(join(storeBuilder.worktreePath, "src/unauthorized.ts"));
    const storeAccepted = await api("POST", `/runs/${runId}/nodes/${storeSlice.id}/deliver`, {
      memberId: storeBuilder.id,
      summary: "Implemented MemoryShardStore passing Oracle",
    });
    expect(storeAccepted.accepted).toBe(true);
    await api("POST", `/members/${storeBuilder.id}/kill`);

    // 6. Parent hierarchically merges both slices, runs root Oracle `test -f src/types.ts && test -f src/store.ts`, and marks Run COMPLETED!
    await expect.poll(async () => (await api("GET", `/runs/${runId}`)).run.status).toBe("COMPLETED");

    const finalDetail = await api("GET", `/runs/${runId}`);
    expect(finalDetail.run.progressPct).toBe(100);
    expect(finalDetail.run.integrationBranch).toBeTruthy();
    expect(finalDetail.ledger.length).toBeGreaterThanOrEqual(4); // 2 OR rejections + 1 Oracle failure + 1 Scope violation

    // Inspect unified diff of verified integration branch before applying
    const runDiff = await api("GET", `/runs/${runId}/diff`);
    expect(runDiff.diff.files.map((f: { path: string }) => f.path)).toEqual(
      expect.arrayContaining(["src/types.ts", "src/store.ts"]),
    );

    // Apply verified integration branch cleanly to main workspace!
    const applied = await api("POST", `/runs/${runId}/apply`);
    expect(applied.applied).toBe(true);
    expect(readFileSync(join(cwd, "src/types.ts"), "utf8")).toContain("ShardStore");
    expect(readFileSync(join(cwd, "src/store.ts"), "utf8")).toContain("MemoryShardStore");
  }, 20_000);

  it("enforces PreToolUse file-scope guardrails and trips the attention loop circuit breaker -> auto-escalates stuck LEAF into 3-way OR tournament -> fast-track winner preempts siblings", async () => {
    const stub = codexStub();
    const { daemon, api, cwd } = fixture(
      { binaryResolver: cli => (cli === "codex" ? stub : null) },
      true,
    );

    // Start a DIRECT_LEAF run with verifyCommand `test -f src/auth/fix.ts`
    const created = await api("POST", "/runs", {
      requirement: "Fix subtle auth race condition",
      repoPath: cwd,
      cliType: "codex",
      mode: "DIRECT_LEAF",
      candidateCount: 3,
      maxConcurrency: 4,
      verifyCommand: "test -f src/auth/fix.ts",
    }, 201);

    const runId = created.run.id as string;
    const rootId = created.rootNode.id as string;

    // Tighten allowedPaths and maxErrorStreak=3 on the leaf node to test guardrails & circuit breaking
    daemon.db.updateNode(rootId, {
      maxAttempts: 2,
      contract: {
        allowedPaths: ["src/auth/**"],
        verifyCommand: "test -f src/auth/fix.ts",
        readOnly: false,
        maxToolCalls: 15,
        maxErrorStreak: 3,
      },
    });

    const pulse1 = created.leadMember;
    const token1 = daemon.webhookEngine.getToken(pulse1.id)!;

    // 1. PreToolUse denies out-of-scope file write immediately!
    const outOfScopeDecision = await api(
      "POST",
      `/webhooks/lifecycle/${pulse1.id}`,
      {
        cliType: "codex",
        rawPayload: {
          hook_event_name: "PreToolUse",
          tool_name: "write_file",
          tool_input: { path: "src/billing/invoice.ts" },
        },
      },
      200,
      token1,
    );
    expect(outOfScopeDecision.action).toBe("deny");
    expect(outOfScopeDecision.reason).toContain("outside your node contract scope");

    // In-scope file write is allowed!
    const inScopeDecision = await api(
      "POST",
      `/webhooks/lifecycle/${pulse1.id}`,
      {
        cliType: "codex",
        rawPayload: {
          hook_event_name: "PreToolUse",
          tool_name: "write_file",
          tool_input: { path: "src/auth/fix.ts" },
        },
      },
      200,
      token1,
    );
    expect(inScopeDecision.action).toBe("allow");

    // 2. Simulate attention loop: 3 consecutive PostToolUse errors on Pulse 1 -> Circuit Breaker kills Pulse 1 and spawns clean Pulse 2!
    for (let i = 1; i <= 3; i++) {
      await api(
        "POST",
        `/webhooks/lifecycle/${pulse1.id}`,
        {
          cliType: "codex",
          rawPayload: {
            hook_event_name: "PostToolUse",
            tool_name: "bash",
            tool_input: { command: "pnpm test" },
            error: `Deadlock timeout #${i}`,
          },
        },
        200,
        token1,
      );
    }

    expect(daemon.db.getMember(pulse1.id)?.status).toBe("CIRCUIT_BROKEN");

    // Wait for clean retry Pulse 2 to spawn automatically with Falsification Ledger rules!
    await expect.poll(async () => {
      const d = await api("GET", `/runs/${runId}`);
      return d.members.length;
    }).toBe(2);

    let detail = await api("GET", `/runs/${runId}`);
    const pulse2 = detail.members[1];
    expect(pulse2.id).not.toBe(pulse1.id);
    // Verify Pulse 2's fresh context capsule received Pulse 1's falsification constraint!
    const pulse2Context = daemon.ptySupervisor.getSessionContext(pulse2.id) ?? "";
    expect(pulse2Context).toContain("FALSIFICATION LEDGER");
    expect(pulse2Context).toContain("Circuit breaker tripped");

    // 3. Trip Circuit Breaker on Pulse 2 as well -> Single-path maxAttempts (2) exhausted -> Auto-escalates LEAF into 3-way OR Breakout Tournament!
    daemon.scheduler.tripCircuitBreaker(pulse2.id, "Second single-path attempt also deadlocked");

    await expect.poll(async () => {
      const d = await api("GET", `/runs/${runId}`);
      const root = d.nodes.find((n: { id: string }) => n.id === rootId);
      const explorers = d.members.filter((m: { pulseKind: string }) => m.pulseKind === "EXPLORE");
      return root?.kind === "OR" && root?.autoEscalated === true && explorers.length === 3;
    }).toBe(true);

    detail = await api("GET", `/runs/${runId}`);
    const explorers = detail.members.filter((m: { pulseKind: string }) => m.pulseKind === "EXPLORE");
    const [c1, c2, c3] = explorers;

    // 4. Contender c2 cracks the bug first, writes src/auth/fix.ts, and calls deliver -> Fast-Track Winner immediately preempts (kills) c1 & c3 and completes the run!
    mkdirSync(join(c2.worktreePath, "src/auth"), { recursive: true });
    writeFileSync(join(c2.worktreePath, "src/auth/fix.ts"), "export const raceFixed = true;\n");

    const breakoutWin = await api("POST", `/runs/${runId}/nodes/${rootId}/deliver`, {
      memberId: c2.id,
      summary: "Fixed auth race using atomic compare-and-swap",
    });
    expect(breakoutWin.accepted).toBe(true);

    // c1 and c3 were preempted (TERMINATED) immediately!
    expect(daemon.db.getMember(c1.id)?.status).toBe("TERMINATED");
    expect(daemon.db.getMember(c3.id)?.status).toBe("TERMINATED");
    await api("POST", `/members/${c2.id}/kill`);

    await expect.poll(async () => (await api("GET", `/runs/${runId}`)).run.status).toBe("COMPLETED");
    expect(daemon.db.getMember(c2.id)?.status).toBe("COMPLETED");
    const finalDetail = await api("GET", `/runs/${runId}`);
    expect(finalDetail.run.circuitBreakCount).toBe(2);
    expect(finalDetail.run.autoEscalationCount).toBe(1);
    expect(finalDetail.insights.oraclePassCount).toBe(1);
  }, 20_000);

  it("preempts hung OR straggler after quorum grace, avoids degraded CLI for Judge, and picks highest-throughput passing proposal", async () => {
    const stub = codexStub();
    const { api, cwd } = fixture(
      {
        binaryResolver: cli => (["codex", "agy", "pi"].includes(cli) ? stub : null),
        orQuorumGraceMs: 150,
        pulseTimeoutMs: 3500,
      },
      true,
    );

    const created = await api("POST", "/runs", {
      requirement: "Optimize throughput engine",
      repoPath: cwd,
      cliType: "codex",
      workerClis: ["codex", "agy", "pi"],
      mode: "EXPLORE_OR",
      candidateCount: 3,
      maxConcurrency: 4,
      verifyCommand: "cat perf.txt",
    }, 201);

    const runId = created.run.id as string;
    const rootId = created.rootNode.id as string;
    const initial = await api("GET", `/runs/${runId}`);
    const [mCodex, mAgy, mPi] = initial.members;
    expect([mCodex.cliType, mAgy.cliType, mPi.cliType]).toEqual(["codex", "agy", "pi"]);

    // Codex and Pi both submit passing proposals; Agy hangs forever without submitting!
    writeFileSync(join(mPi.worktreePath, "perf.txt"), "SMOKE_OK throughput=250000 ops/s\n");
    writeFileSync(join(mCodex.worktreePath, "perf.txt"), "SMOKE_OK throughput=610000 ops/s\n");

    await api("POST", `/runs/${runId}/nodes/${rootId}/proposals`, {
      memberId: mPi.id,
      title: "Pi 250k Engine",
      summary: "250k ops/s",
      couplingScore: 8,
    });
    await api("POST", `/members/${mPi.id}/kill`);

    const pCodex = await api("POST", `/runs/${runId}/nodes/${rootId}/proposals`, {
      memberId: mCodex.id,
      title: "Codex 610k Engine",
      summary: "610k ops/s",
      couplingScore: 8,
    });
    await api("POST", `/members/${mCodex.id}/kill`);

    // mAgy never submits and never exits on its own -> quorum grace preempts mAgy,
    // spawns Judge on healthy CLI ("pi", NOT degraded "agy"!), and completes cleanly picking 610k winner!
    await expect.poll(async () => (await api("GET", `/runs/${runId}`)).run.status, { timeout: 12_000 }).toBe("COMPLETED");

    const done = await api("GET", `/runs/${runId}`);
    const judge = done.members.find((m: { pulseKind: string }) => m.pulseKind === "ADJUDICATE");
    expect(judge).toBeTruthy();
    expect(judge.cliType).toBe("pi");
    const root = done.nodes.find((n: { id: string }) => n.id === rootId);
    expect(root.winningProposalId).toBe(pCodex.proposal.id);
  }, 15_000);
});

describe("OR settlement without a periodic hedge tick", () => {
  async function tournament(verifyCommand: string) {
    const stub = codexStub();
    const { daemon, api, cwd } = fixture({ binaryResolver: cli => cli === "codex" ? stub : null }, true);
    const { run, rootNode, leadMember } = await api("POST", "/runs", {
      requirement: "Compare patches", mode: "EXPLORE_OR", cliType: "codex", repoPath: cwd,
      candidateCount: 1, enableHedging: false, verifyCommand,
    }, 201);
    writeFileSync(join(leadMember.worktreePath, "change"), "patch");
    return { daemon, api, run, rootNode, leadMember };
  }

  it("settles the last recovered patch after verification and preserves its process outcome", async () => {
    const { daemon, api, run, leadMember } = await tournament("test -f change");
    await api("POST", `/members/${leadMember.id}/kill`);
    await expect.poll(async () => (await api("GET", `/runs/${run.id}`)).run.status).toBe("COMPLETED");
    const detail = await api("GET", `/runs/${run.id}`);
    expect(detail.proposals).toMatchObject([{ status: "SELECTED", oracleResult: { passed: true } }]);
    expect(detail.members[0].status).toBe("TERMINATED");
    daemon.db.createNode(run.id, { kind: "LEAF", status: "READY", title: "Pending", prompt: "Implement" });
    await api("POST", `/runs/${run.id}/apply`, {}, 409);
  });

  it.each([false, true])("does not duplicate an in-flight submission on exit (cancel=%s)", async cancel => {
    const { daemon, api, run, rootNode, leadMember } = await tournament("sleep 0.2 && test -f change");
    const path = `/runs/${run.id}/nodes/${rootNode.id}/proposals`;
    const payload = { memberId: leadMember.id, title: "Explicit", summary: "Submitted patch" };
    await api("POST", path, { ...payload, memberId: "unknown" }, 404);
    const pending = daemon.scheduler.submitProposal(run.id, rootNode.id, { ...payload, proposedSlices: [] });
    await api("POST", path, payload, 409);
    await api("POST", `/members/${leadMember.id}/kill`);
    if (cancel) {
      await api("POST", `/runs/${run.id}/cancel`);
      await expect(pending).rejects.toThrow("closed");
    } else {
      await pending;
    }
    const detail = await api("GET", `/runs/${run.id}`);
    expect(detail.run.status).toBe(cancel ? "CANCELLED" : "COMPLETED");
    expect(detail.proposals.map((p: { title: string }) => p.title)).toEqual(cancel ? [] : ["Explicit"]);
    await api("POST", path, payload, 409);
  });
});
