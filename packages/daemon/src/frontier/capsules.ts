import type {
  CliType,
  FalsificationEntry,
  FrontierNode,
  NodeProposal,
  PulseKind,
  TeamRun,
} from "@swarm-it/protocol";

function formatLedgerSection(ledger: readonly FalsificationEntry[], nodeId: string): string {
  if (ledger.length === 0) return "";
  const prioritized = [
    ...ledger.filter(e => e.nodeId === nodeId),
    ...ledger.filter(e => e.nodeId !== nodeId),
  ].slice(0, 8);
  return [
    "=== FALSIFICATION LEDGER (DO NOT REPEAT THESE DEAD ENDS) ===",
    ...prioritized.map((e, i) => `${i + 1}. [${e.source}] ${e.constraintRule}`),
  ].join("\n");
}

function formatContractSection(node: FrontierNode): string {
  const lines: string[] = ["=== FROZEN NODE CONTRACT ==="];
  if (node.contract.interfaceSpec?.trim()) {
    lines.push("Interface / Invariants:\n" + node.contract.interfaceSpec.trim());
  }
  if (node.contract.readOnly) {
    lines.push("File Scope: READ-ONLY (file mutations will be blocked by hook guardrails).");
  } else if (node.contract.allowedPaths.length > 0) {
    lines.push(`Allowed File Scope: ${node.contract.allowedPaths.join(", ")} (edits outside this scope are blocked & rejected).`);
  } else {
    lines.push("Allowed File Scope: Repository workspace (keep changes minimal and cohesive).");
  }
  if (node.contract.forbiddenPaths.length > 0) {
    lines.push(`Forbidden Paths: ${node.contract.forbiddenPaths.join(", ")}`);
  }
  if (node.contract.verifyCommand?.trim()) {
    lines.push(`External Daemon Oracle: \`${node.contract.verifyCommand.trim()}\` (must exit 0 to accept delivery).`);
  }
  lines.push(
    `Pulse Attention Budget: max ${node.contract.maxToolCalls} tool calls, circuit-breaker after ${node.contract.maxErrorStreak} consecutive errors.`,
  );
  return lines.join("\n");
}

export interface BuildCapsuleInput {
  run: TeamRun;
  node: FrontierNode;
  pulseKind: PulseKind;
  lens?: string | null;
  hypothesisHint?: string | null;
  proposals?: readonly NodeProposal[];
  ledger: readonly FalsificationEntry[];
  installedClis?: readonly CliType[];
  conflictContext?: string | null;
}

export function buildPulseCapsule(input: BuildCapsuleInput): {
  systemContext: string;
  initialPrompt: string;
} {
  const {
    run,
    node,
    pulseKind,
    lens,
    hypothesisHint,
    proposals = [],
    ledger,
    installedClis = [],
    conflictContext,
  } = input;

  const contractBlock = formatContractSection(node);
  const ledgerBlock = formatLedgerSection(ledger, node.id);
  const cliNote = installedClis.length > 1
    ? `Heterogeneous CLI pool active: ${installedClis.join(", ")}.`
    : "";

  if (pulseKind === "EXPLORE") {
    const fastTrackMode = Boolean(
      node.autoEscalated && node.contract.verifyCommand?.trim(),
    );
    const systemContext = [
      `[swarm-it Stateless Pulse — OR Contender${lens ? ` · Lens: ${lens}` : ""}]`,
      "You are operating in an isolated Git worktree with zero shared chat noise.",
      cliNote,
      contractBlock,
      ledgerBlock,
    ].filter(Boolean).join("\n\n");

    const initialPrompt = fastTrackMode
      ? [
          `OR BREAKOUT TOURNAMENT — Goal: ${node.title}`,
          node.prompt,
          lens ? `Assigned Angle: ${lens}` : "",
          hypothesisHint ? `Specific Hypothesis to Test: ${hypothesisHint}` : "",
          `Implement and verify your hypothesis directly in this isolated worktree. Once \`${node.contract.verifyCommand}\` passes, run:`,
          '  swarm-it deliver --summary "<root cause & verified fix>"',
          "The first contender whose worktree passes the Daemon's external Oracle immediately wins and preempts slower branches.",
        ].filter(Boolean).join("\n\n")
      : [
          `OR EXPLORATION & ARCHITECTURE TOURNAMENT — Goal: ${node.title}`,
          `Project Requirement:\n${run.requirement}`,
          node.prompt !== run.requirement ? `Node Focus:\n${node.prompt}` : "",
          lens ? `Assigned Engineering Lens: ${lens} (optimize your design and implementation from this perspective without groupthink).` : "",
          hypothesisHint ? `Hypothesis Direction: ${hypothesisHint}` : "",
          node.contract.verifyCommand?.trim()
            ? `1. Implement a complete, production-ready solution satisfying EVERY requirement bullet in this isolated Git worktree, and verify it with \`${node.contract.verifyCommand.trim()}\` plus targeted edge-case checks.`
            : "1. Implement a complete, production-ready solution satisfying EVERY requirement bullet directly in this isolated Git worktree, and run targeted repository tests / edge-case probes on all affected modules.",
          "2. Audit every single bullet in the specification for subtle edge cases, cross-file call sites, error message formatting, and potential regressions. Keep your working tree clean of temporary scratch scripts.",
          "3. Submit your completed worktree implementation before exiting (omit `--slices-file` once your implementation is complete):",
          '  swarm-it propose --title "<concise scheme title>" --summary "<files changed + requirement-by-requirement verification results>" --coupling-score <0..10>',
        ].filter(Boolean).join("\n\n");

    return { systemContext, initialPrompt };
  }

  if (pulseKind === "ADJUDICATE") {
    const proposalCards = proposals.map((p, idx) => [
      `--- Candidate #${idx + 1} (ID: ${p.id}) ---`,
      `Lens / CLI: ${p.lens ?? "general"} (${p.cliType})`,
      `Title: ${p.title}`,
      `Summary:\n${p.summary}`,
      p.contractSpec ? `Proposed Contract:\n${p.contractSpec}` : "",
      p.verifyCommand ? `Proposed Oracle Command: ${p.verifyCommand}` : "",
      p.couplingScore != null ? `Self-Reported Decoupling Score: ${p.couplingScore}/10` : "",
      p.worktreePath ? `Candidate Worktree Path (inspectable read-only): ${p.worktreePath}` : "",
      p.branchName ? `Candidate Git Branch: ${p.branchName}` : "",
      p.changedFiles.length > 0 ? `Spike Changed Files (${p.diffSummary ?? ""}): ${p.changedFiles.join(", ")}` : "Spike Files: none",
      p.oracleResult
        ? `Daemon-Verified Oracle Result: ${p.oracleResult.passed ? "PASSED" : "FAILED"} (exit=${p.oracleResult.exitCode})\nOracle Output:\n${p.oracleResult.output.slice(0, 1200)}`
        : "",
      p.proposedSlices.length > 0
        ? `Proposed Parallel AND Slices (${p.proposedSlices.length}): ${p.proposedSlices.map(s => s.title).join(" | ")}`
        : "",
    ].filter(Boolean).join("\n")).join("\n\n");

    const systemContext = [
      "[swarm-it Stateless Pulse — Blind OR Judge (READ-ONLY)]",
      "Evaluate competing proposals objectively on: (1) Empirical verification & adversarial edge-case testing against README/spec invariants, (2) Throughput/code quality, and (3) Interface decoupling (parallelizability beta -> 0).",
      contractBlock,
      ledgerBlock,
    ].filter(Boolean).join("\n\n");

    const initialPrompt = [
      `ADJUDICATE OR NODE: ${node.title}`,
      `Original Requirement:\n${run.requirement}`,
      "Competing Proposals:\n" + proposalCards,
      "Instructions for Rigorous Cross-Contender Falsification & Synthesis (STRICT LATENCY BUDGET: <= 10 tool calls, < 35s!):",
      "1. Cross-Run Contender Tests First (1-2 bash calls): In a single bash script, run every candidate's newly authored unit tests against EVERY candidate's worktree (and inspect `git -C <worktreePath> diff HEAD~1 --stat`), immediately exposing any blind spot or missing requirement across candidates. Do NOT write huge custom test suites from scratch.",
      "2. Targeted Edge-Case Spot Check (1-3 tool calls): Read the changed source files on any disagreement or subtle spec rule (error text, edge types, empty/timeout cases).",
      "3. Synthesize Immediately:",
      "   - Pick the candidate with the highest cross-test pass rate and cleanest implementation as `--winner <proposal-id>`.",
      "   - If `--winner` already passes 100% of cross-contender tests and spec rules, pass `--slices-json '[]'` immediately so its verified branch completes with zero extra delay.",
      "   - ONLY if a concrete failing cross-test or missing spec rule is proven on `--winner`, write 1-2 surgical repair slices (with disjoint `allowedPaths` and exact line-level fix instructions) to `/tmp/adj-slices.json` and pass `--slices-file /tmp/adj-slices.json`!",
      "Execute:",
      '  swarm-it adjudicate --winner <proposal-id> --rationale "<empirical cross-test comparison>" [--slices-file /tmp/adj-slices.json]',
    ].join("\n\n");

    return { systemContext, initialPrompt };
  }

  if (pulseKind === "FISSION") {
    const targetSlices = Math.min(Math.max(3, run.maxConcurrency || 4), 8);
    const systemContext = [
      "[swarm-it Stateless Pulse — AND Contract & Fission Compiler (t0)]",
      `Inspect target repository layout rapidly, define shared cross-module invariants, and partition ALL target source modules into ${targetSlices} balanced, orthogonal parallel slices with strictly disjoint allowedPaths.`,
      contractBlock,
      ledgerBlock,
    ].filter(Boolean).join("\n\n");

    const initialPrompt = [
      `COMPILE CONTRACT & FISSION SLICES: ${node.title}`,
      node.prompt,
      "CRITICAL t0 LATENCY DISCIPLINE (T(N) = t0 + W / N^lambda — keep t0 under 45s!):",
      "- If this goal touches <= 1 small file, implement it directly and run `swarm-it deliver --summary \"...\"`.",
      "- Otherwise, DO NOT edit repository files and DO NOT read thousands of lines of method bodies during FISSION! Each parallel slice builder will read its own assigned files in full.",
      "- Spend at most 2-4 fast shell/search calls (e.g. `wc -l`, `grep -c 'pass'`, directory listing) surveying which source modules need implementation and their line/stub sizes so load is evenly balanced.",
      `- Partition 100% of target source files to be implemented across ${targetSlices} parallel slices with strictly disjoint \`allowedPaths\` (leave ZERO target source modules unassigned, and keep read-only \`tests/\` out of \`allowedPaths\` unless test authoring was explicitly requested).`,
      "- In each slice's `prompt`, list its exact owned source files AND mention which existing unit test files (e.g. `tests/test_<subsystem>.py`) the builder should run locally for fast feedback. Omit per-slice `verifyCommand` (leave null/omitted) so parallel slices never block on not-yet-merged sibling modules — the Daemon runs the full integration Oracle automatically after all parallel slices merge!",
      "- Write shared cross-module interface invariants to `/tmp/contract.txt`, write the slice array to `/tmp/fission-slices.json`, and execute immediately:",
      '  swarm-it fission --contract-file /tmp/contract.txt --slices-file /tmp/fission-slices.json',
      '  (Slice JSON format: [{"key":"sliceA","title":"...","prompt":"Detailed implementation spec + local test command hint...","domain":"frontend-ui|backend-systems|repo-debug","allowedPaths":["path/to/fileA.py","path/to/fileB.py"],"dependsOn":[]}])',
    ].join("\n\n");

    return { systemContext, initialPrompt };
  }

  if (pulseKind === "INTEGRATE") {
    const systemContext = [
      "[swarm-it Stateless Pulse — Hierarchical Branch Integrator]",
      "Resolve merge conflicts and fix all remaining cross-module integration test failures across merged child slices.",
      contractBlock,
      ledgerBlock,
    ].filter(Boolean).join("\n\n");

    const initialPrompt = [
      `INTEGRATE AND SUBSYSTEM: ${node.title}`,
      conflictContext ?? "Merge child branches cleanly and pass the subsystem verification command.",
      "High-Throughput Integration Checklist:",
      "1. Run the verification suite immediately to group failing tests by root cause (and scan source modules for any leftover `pass` / `NotImplementedError` stubs that a slice missed).",
      "2. Fix cross-module import, signature, exception, and edge-case mismatches systematically in the source modules (do NOT tamper with official test suites).",
      "3. Re-run the verification command to confirm pass-rate convergence, clean any temporary scratch files, and execute:",
      '  swarm-it deliver --summary "<integration resolution summary>"',
    ].join("\n\n");

    return { systemContext, initialPrompt };
  }

  // Default: IMPLEMENT pulse on LEAF node
  const systemContext = [
    "[swarm-it Stateless Pulse — Isolated Contract Builder]",
    "Execute ONLY your assigned contract slice inside this isolated Git worktree. Do not modify files outside allowedPaths.",
    contractBlock,
    ledgerBlock,
  ].filter(Boolean).join("\n\n");

  const initialPrompt = [
    `IMPLEMENT SLICE: ${node.title}`,
    node.prompt,
    "Implementation Discipline:",
    "- Implement EVERY stubbed function, method, and class inside your assigned `allowedPaths` completely (leave zero unimplemented `pass` or `NotImplementedError` bodies behind).",
    "- Read docstrings, type signatures, and any relevant read-only unit test files carefully so edge cases, defaults, and error messages match expectations.",
    "- Run targeted python / pytest checks on your modules to verify behavior (note: tests exercising unmerged sibling modules outside `allowedPaths` will pass after integration; never edit files outside `allowedPaths`).",
    "- Remove any temporary scratch files before delivering.",
    "Exit Protocol (choose exactly one):",
    "1. Standard completion (verified by Daemon running the external Oracle / Scope Audit):",
    '   swarm-it deliver --summary "<concise summary of changes & verification>"',
    "2. Sub-fission if this slice spans multiple separable modules:",
    '   swarm-it fission --contract "<sub-contract>" --slices-json \'[...]\'',
    "3. Tournament escalation if blocked by an unexpected architectural ambiguity or deep deadlock:",
    '   swarm-it escalate --reason "<concrete blocker & evidence>" --hypothesis "<approach A>" --hypothesis "<approach B>"',
  ].join("\n\n");

  return { systemContext, initialPrompt };
}
