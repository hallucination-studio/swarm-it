import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentProfile,
  CalibrateRouterRequest,
  CalibrateRouterResponse,
  CalibrationProbeResult,
  CapabilityDomain,
  CliType,
  ModelCapabilityStat,
  ReasoningEffort,
} from "@swarm-it/protocol";
import type { SwarmDatabase } from "../db/index.js";
import { discoverLocalProfiles } from "./discovery.js";
import { assertAllowedProfiles, resolveSafeAgyModel } from "./policy.js";

interface MicroProbeSpec {
  domain: CapabilityDomain;
  setupFiles: Record<string, string>;
  verifyFile: string;
  prompt: string;
}

const MICRO_PROBES: ReadonlyArray<MicroProbeSpec> = [
  {
    domain: "frontend-ui",
    setupFiles: {
      "verify-ui.mjs": `import assert from "node:assert/strict";
import { renderDataGrid } from "./ui-grid.mjs";

const rows = [
  { id: 1, name: "Alpha <script>", role: "Admin", score: 82 },
  { id: 2, name: "Beta & Co", role: "Editor", score: 95 },
  { id: 3, name: "Gamma", role: "Viewer", score: 70 },
];

const html1 = renderDataGrid(rows, { query: "ta", sortBy: "score", sortDir: "desc", selectedId: 2 });
assert.ok(html1.includes('role="grid"'), "must include ARIA grid role");
assert.ok(!html1.includes("<script>"), "must escape HTML entities against XSS");
assert.ok(html1.includes("Beta &amp; Co"), "must escape ampersand");
assert.ok(html1.includes('aria-selected="true"'), "must mark selected row");
assert.ok(html1.includes('data-sort-dir="desc"'), "must expose sort direction attribute");

const htmlEmpty = renderDataGrid(rows, { query: "nonexistent" });
assert.ok(htmlEmpty.includes('class="empty-state"'), "must render empty-state element when filtered empty");
console.log("UI_PROBE_OK");
`,
    },
    verifyFile: "verify-ui.mjs",
    prompt:
      'Create ES module `ui-grid.mjs` exporting `renderDataGrid(rows, state = {})` (`{ query, sortBy, sortDir, selectedId }`) that filters rows case-insensitively by `name` or `role`, sorts by `sortBy` (`asc`|`desc`), escapes HTML entities (`& < > " \'`), renders `<div role="grid" data-sort-dir="...">` with row items (`aria-selected="true"` when `row.id === selectedId`) or `<div class="empty-state">` when empty. Run `node verify-ui.mjs` until it prints `UI_PROBE_OK` and exits 0.',
  },
  {
    domain: "backend-systems",
    setupFiles: {
      "verify-backend.mjs": `import assert from "node:assert/strict";
import { LedgerService } from "./ledger.mjs";

const svc = new LedgerService();
svc.createAccount("a", 100);
svc.createAccount("b", 50);

const r1 = svc.transfer({ txId: "tx-1", from: "a", to: "b", amount: 30 });
assert.equal(r1.balanceFrom, 70);
assert.equal(r1.balanceTo, 80);

// Idempotent replay with same txId must NOT double-charge
const r2 = svc.transfer({ txId: "tx-1", from: "a", to: "b", amount: 30 });
assert.deepEqual(r2, r1);
assert.equal(svc.getBalance("a"), 70);
assert.equal(svc.getBalance("b"), 80);

// Insufficient funds must throw and preserve atomic state
assert.throws(() => svc.transfer({ txId: "tx-2", from: "a", to: "b", amount: 999 }), /insufficient/i);
assert.equal(svc.getBalance("a"), 70);
assert.equal(svc.getBalance("b"), 80);
console.log("BACKEND_PROBE_OK");
`,
    },
    verifyFile: "verify-backend.mjs",
    prompt:
      "Create ES module `ledger.mjs` exporting class `LedgerService` with `createAccount(id, initialBalance)`, `getBalance(id)`, and idempotent atomic `transfer({ txId, from, to, amount })` returning `{ txId, balanceFrom, balanceTo }` (throwing an Error matching `/insufficient/i` when funds are insufficient and replaying identical `txId` without double-charging). Run `node verify-backend.mjs` until it prints `BACKEND_PROBE_OK` and exits 0.",
  },
  {
    domain: "repo-debug",
    setupFiles: {
      "normalizer.mjs": `export function normalizeKey(ns, rawKey) {
  return \`\${ns.trim()}:\${String(rawKey).trim()}\`;
}
`,
      "window-cache.mjs": `import { normalizeKey } from "./normalizer.mjs";

export class WindowCache {
  constructor(ttlMs = 1000) {
    this.ttlMs = ttlMs;
    this.store = new Map();
  }

  set(ns, key, value, nowMs) {
    const k = normalizeKey(ns, key).toLowerCase();
    this.store.set(k, { value, expiresAt: nowMs + this.ttlMs });
  }

  get(ns, key, nowMs) {
    // BUG 1: missing .toLowerCase() causes case-mismatch misses
    // BUG 2: expiration boundary should evict when nowMs >= entry.expiresAt
    const k = normalizeKey(ns, key);
    const entry = this.store.get(k);
    if (!entry) return undefined;
    if (nowMs > entry.expiresAt) {
      this.store.delete(k);
      return undefined;
    }
    return entry.value;
  }
}
`,
      "verify-debug.mjs": `import assert from "node:assert/strict";
import { WindowCache } from "./window-cache.mjs";

const cache = new WindowCache(500);
cache.set("Users", "Alice", { plan: "pro" }, 1000);

// PASS_TO_PASS baseline checks
assert.equal(cache.get("Users", "unknown", 1100), undefined);

// FAIL_TO_PASS 1: case-insensitive namespace & key lookup consistency
assert.deepEqual(cache.get("users", "alice", 1200), { plan: "pro" });

// FAIL_TO_PASS 2: exact TTL boundary eviction at nowMs === 1500
assert.equal(cache.get("users", "alice", 1500), undefined);
console.log("DEBUG_PROBE_OK");
`,
    },
    verifyFile: "verify-debug.mjs",
    prompt:
      "Inspect `normalizer.mjs`, `window-cache.mjs`, and `verify-debug.mjs`. Fix the bugs in the codebase without altering `verify-debug.mjs` so `node verify-debug.mjs` prints `DEBUG_PROBE_OK` and exits 0.",
  },
];

function buildProbeCliArgs(profile: AgentProfile, prompt: string): string[] {
  const effort: ReasoningEffort = profile.effort ?? "medium";
  switch (profile.cliType) {
    case "codex": {
      const args = [
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
        "--color",
        "never",
      ];
      if (profile.model) args.push("-m", profile.model);
      args.push("-c", `model_reasoning_effort="${effort}"`);
      args.push(prompt);
      return args;
    }
    case "agy": {
      const safeModel = resolveSafeAgyModel(profile.model, effort);
      return [
        "--no-server",
        "--dangerously-skip-permissions",
        "--model",
        safeModel,
        "--new-project",
        "-p",
        prompt,
      ];
    }
    case "dsh": {
      return [
        "--profile",
        "headless",
        "--permission-mode",
        "workspace-write",
        "--approval-policy",
        "never",
        prompt,
      ];
    }
    case "pi": {
      const args = ["-p", "--no-session"];
      if (profile.model) args.push("--model", profile.model);
      const piThinking = effort === "none" ? "off" : effort;
      args.push("--thinking", piThinking);
      args.push(prompt);
      return args;
    }
    default:
      return [prompt];
  }
}

function execProcessWithTimeout(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number; timedOut: boolean; output: string; durationMs: number }> {
  const start = Date.now();
  return new Promise(resolve => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: { ...process.env, CI: "1", NO_COLOR: "1" },
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid && process.platform !== "win32") {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall back to direct child kill.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Already exited.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 500).unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 8000) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 8000) stderr += chunk.toString("utf8");
    });

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        timedOut,
        output: `${stdout}\n${stderr}`.trim().slice(0, 2000),
        durationMs: Math.max(1, Date.now() - start),
      });
    };

    child.on("error", err => {
      stderr += err.message;
      finish(127);
    });
    child.on("close", code => finish(code ?? (timedOut ? 124 : 1)));
  });
}

async function runSingleMicroProbe(
  binaryPath: string,
  profile: AgentProfile,
  probe: MicroProbeSpec,
  timeoutMs: number,
  hasCustomBinaryResolver: boolean,
): Promise<CalibrationProbeResult> {
  const workDir = mkdtempSync(join(tmpdir(), `swarm-cal-${profile.cliType}-${probe.domain}-`));
  try {
    for (const [filename, content] of Object.entries(probe.setupFiles)) {
      writeFileSync(join(workDir, filename), content, "utf8");
    }

    const cliArgs = hasCustomBinaryResolver
      ? [probe.prompt]
      : buildProbeCliArgs(profile, probe.prompt);
    const agentRes = await execProcessWithTimeout(binaryPath, cliArgs, workDir, timeoutMs);

    const verifyRes = agentRes.timedOut
      ? { exitCode: 124, output: "Probe timed out" }
      : await execProcessWithTimeout(process.execPath, [probe.verifyFile], workDir, 10_000);

    const passed = !agentRes.timedOut && verifyRes.exitCode === 0;
    return {
      profileId: profile.id,
      cliType: profile.cliType,
      model: profile.model ?? (profile.cliType === "agy" ? resolveSafeAgyModel(null, profile.effort) : "default"),
      effort: profile.effort ?? "medium",
      domain: probe.domain,
      passed,
      durationMs: agentRes.durationMs,
      timedOut: agentRes.timedOut,
      output: (verifyRes.output || agentRes.output).slice(0, 600),
    };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

export async function calibrateRouterProfiles(options: {
  db: SwarmDatabase;
  resolveBinary: (cliType: CliType) => string | null;
  request?: CalibrateRouterRequest;
  hasCustomBinaryResolver?: boolean;
}): Promise<CalibrateRouterResponse> {
  const { db, resolveBinary, request = {}, hasCustomBinaryResolver = false } = options;

  if (request.profiles) {
    assertAllowedProfiles(request.profiles);
  }

  const discoveredProfiles =
    request.profiles && request.profiles.length > 0
      ? request.profiles
      : discoverLocalProfiles({
          resolveBinary,
          allowedClis: request.cliTypes,
          hasCustomBinaryResolver,
        });

  assertAllowedProfiles(discoveredProfiles);

  const selectedDomains =
    request.domains && request.domains.length > 0
      ? new Set<CapabilityDomain>(request.domains)
      : null;
  const probesToRun = request.quick
    ? MICRO_PROBES.slice(0, 1)
    : MICRO_PROBES.filter(p => !selectedDomains || selectedDomains.has(p.domain));

  const timeoutMs = request.timeoutMs ?? 75_000;

  // Group profiles by cliType so distinct CLIs (`codex`, `agy`, `pi`) calibrate in parallel
  // while profiles sharing a single CLI rate-limit run sequentially without contention!
  const byCli = new Map<CliType, AgentProfile[]>();
  for (const profile of discoveredProfiles) {
    if (profile.enabled === false) continue;
    const list = byCli.get(profile.cliType) ?? [];
    list.push(profile);
    byCli.set(profile.cliType, list);
  }

  const probeResults: CalibrationProbeResult[] = [];

  await Promise.all(
    [...byCli.entries()].map(async ([cliType, cliProfiles]) => {
      const binary = resolveBinary(cliType);
      if (!binary) return;
      for (const profile of cliProfiles) {
        for (const probe of probesToRun) {
          const result = await runSingleMicroProbe(
            binary,
            profile,
            probe,
            timeoutMs,
            hasCustomBinaryResolver,
          );
          probeResults.push(result);
          db.recordPulseCapabilityOutcome({
            profile,
            domain: probe.domain,
            passed: result.passed,
            durationMs: result.durationMs,
            timedOut: result.timedOut,
            errorText: result.passed ? null : result.output,
          });
          // Also roll into "general" aggregate prior for unseen domains
          db.recordPulseCapabilityOutcome({
            profile,
            domain: "general",
            passed: result.passed,
            durationMs: result.durationMs,
            timedOut: result.timedOut,
            errorText: result.passed ? null : result.output,
          });
        }
      }
    }),
  );

  const updatedStats: ModelCapabilityStat[] = db.listCapabilityStats();
  return {
    discoveredProfiles,
    probes: probeResults,
    updatedStats,
  };
}
