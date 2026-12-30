import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import type {
  CapabilityDomain,
  GateZeroDecision,
  PulseKind,
  ReasoningEffort,
} from "@swarm-it/protocol";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  "coverage",
  "venv",
  ".venv",
  "__pycache__",
  "target",
  "vendor",
  ".swarm-it",
]);

const FRONTEND_EXTS = new Set([
  ".tsx",
  ".jsx",
  ".vue",
  ".svelte",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
]);

const BACKEND_EXTS = new Set([
  ".py",
  ".go",
  ".rs",
  ".sql",
  ".prisma",
  ".proto",
  ".rb",
  ".java",
  ".kt",
  ".php",
]);

const CODE_EXTS = new Set([
  ...FRONTEND_EXTS,
  ...BACKEND_EXTS,
  ".ts",
  ".js",
  ".mjs",
  ".cjs",
]);

export interface RepoFootprint {
  fileCount: number;
  totalLoc: number;
  stubFileCount: number;
  stubCount: number;
  hasFrontend: boolean;
  hasBackend: boolean;
  hasTests: boolean;
}

export function scanRepoFootprint(repoPath?: string | null, maxFiles = 2500): RepoFootprint {
  if (!repoPath || !existsSync(repoPath)) {
    return {
      fileCount: 0,
      totalLoc: 0,
      stubFileCount: 0,
      stubCount: 0,
      hasFrontend: false,
      hasBackend: false,
      hasTests: false,
    };
  }

  let fileCount = 0;
  let totalLoc = 0;
  let stubFileCount = 0;
  let stubCount = 0;
  let hasFrontend = false;
  let hasBackend = false;
  let hasTests = false;

  const stack = [repoPath];
  while (stack.length > 0 && fileCount < maxFiles) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (fileCount >= maxFiles) break;
      if (entry.name.startsWith(".") && entry.name !== ".github") {
        if (IGNORED_DIRS.has(entry.name) || entry.isDirectory()) continue;
      }
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!CODE_EXTS.has(ext)) continue;

      fileCount++;
      const fullPath = join(dir, entry.name);
      const lowerPath = fullPath.toLowerCase();

      if (FRONTEND_EXTS.has(ext) || /\/(components|pages|views|ui|frontend|client|styles)\//.test(lowerPath)) {
        hasFrontend = true;
      }
      if (BACKEND_EXTS.has(ext) || /\/(api|server|backend|db|database|migrations|routes|controllers|services)\//.test(lowerPath)) {
        hasBackend = true;
      }
      const isTestFile =
        /\.(test|spec)\.[a-z0-9]+$/.test(lowerPath) ||
        /\/(test|tests|__tests__|e2e|playwright)\//.test(lowerPath);
      if (isTestFile) {
        hasTests = true;
      }

      try {
        const st = statSync(fullPath);
        if (st.size > 0 && st.size <= 196_608) {
          const buf = readFileSync(fullPath);
          let lines = 1;
          for (let i = 0; i < buf.length; i++) {
            if (buf[i] === 10) lines++;
          }
          totalLoc += lines;
          if (!isTestFile) {
            const text = buf.toString("utf8");
            const matches =
              text.match(
                /(?:^\s*pass\s*$|NotImplementedError|throw new Error\(["'](?:TODO|Not implemented))/gm,
              ) ?? [];
            if (matches.length >= 3) {
              stubFileCount++;
              stubCount += matches.length;
            }
          }
        } else if (st.size > 196_608) {
          totalLoc += Math.round(st.size / 42);
        }
      } catch {
        totalLoc += 40;
      }
    }
  }

  return { fileCount, totalLoc, stubFileCount, stubCount, hasFrontend, hasBackend, hasTests };
}

export function classifyDomain(input: {
  title?: string | null;
  prompt?: string | null;
  allowedPaths?: readonly string[];
  explicitDomain?: CapabilityDomain | null;
  pulseKind?: PulseKind | null;
}): CapabilityDomain {
  if (input.explicitDomain) return input.explicitDomain;
  if (input.pulseKind === "FISSION" || input.pulseKind === "ADJUDICATE") {
    return "architecture";
  }

  const paths = input.allowedPaths ?? [];
  if (paths.length > 0) {
    let uiHits = 0;
    let beHits = 0;
    let testHits = 0;
    for (const raw of paths) {
      const p = raw.toLowerCase();
      const ext = extname(p.replace(/\*+$/, ""));
      if (/\.(test|spec)\./.test(p) || /(^|\/)(test|tests|__tests__|e2e|playwright|cypress)(\/|$)/.test(p)) {
        testHits++;
      } else if (
        FRONTEND_EXTS.has(ext) ||
        /(^|\/)(components|pages|views|ui|frontend|client|public|styles|widgets)(\/|$)/.test(p)
      ) {
        uiHits++;
      } else if (
        BACKEND_EXTS.has(ext) ||
        /(^|\/)(api|server|backend|db|database|schema|migrations|routes|controllers|services|models|pkg|cmd|internal)(\/|$)/.test(p)
      ) {
        beHits++;
      }
    }
    if (testHits > 0 && uiHits === 0 && beHits === 0) return "verification";
    if (uiHits > 0 && beHits === 0) return "frontend-ui";
    if (beHits > 0 && uiHits === 0) return "backend-systems";
  }

  const text = `${input.title ?? ""}\n${input.prompt ?? ""}`.toLowerCase();
  const hasUiWords = /\b(ui|frontend|front-end|react|vue|svelte|jsx|tsx|css|tailwind|dom|html|layout|modal|dialog|button|form|dashboard|playwright|component|page|chart|canvas)\b/.test(text);
  const hasBeWords = /\b(backend|back-end|api|rest|graphql|database|sqlite|postgres|mysql|sql|schema|endpoint|server|auth|jwt|middleware|queue|worker|grpc|storage|persistence)\b/.test(text);
  const hasDebugWords = /\b(bug|fix|regression|crash|exception|traceback|stack trace|deadlock|race condition|failing test|issue|broken|error when|fails to)\b/.test(text);
  const hasTestWords = /\b(e2e test|unit test|test suite|playwright test|integration test|verification script)\b/.test(text);

  if (hasDebugWords && !hasUiWords) return "repo-debug";
  if (hasUiWords && hasBeWords) return hasDebugWords ? "repo-debug" : "architecture";
  if (hasUiWords) return "frontend-ui";
  if (hasBeWords) return "backend-systems";
  if (hasDebugWords) return "repo-debug";
  if (hasTestWords) return "verification";
  return "general";
}

export function detectRequirementDomains(
  requirement: string,
  footprint: RepoFootprint,
): CapabilityDomain[] {
  const domains = new Set<CapabilityDomain>();
  const lower = requirement.toLowerCase();

  if (
    footprint.hasFrontend ||
    /\b(ui|frontend|front-end|react|vue|css|tailwind|html|page|component|modal|form|dashboard|browser|client|playwright)\b/.test(lower)
  ) {
    domains.add("frontend-ui");
  }
  if (
    footprint.hasBackend ||
    /\b(backend|back-end|api|database|sql|sqlite|postgres|schema|endpoint|server|crud|auth|rest|grpc|persistence)\b/.test(lower)
  ) {
    domains.add("backend-systems");
  }
  if (
    /\b(bug|fix|regression|issue|crash|failing|error|resolve|patch|broken|incorrect)\b/.test(lower)
  ) {
    domains.add("repo-debug");
  }
  if (
    footprint.hasTests ||
    /\b(test|playwright|pytest|vitest|jest|e2e|verify)\b/.test(lower)
  ) {
    domains.add("verification");
  }

  if (domains.size === 0) domains.add("general");
  return [...domains];
}

/**
 * Grounded in Anthropic's scaling agents evidence:
 * - Reserve `high` reasoning effort for serial contract/fission setup (t0), OR breakthroughs,
 *   conflict integration, and retry attempts.
 * - Use `medium` fast effort on first-attempt parallel `IMPLEMENT` slices so AND barriers
 *   converge at peak wall-clock velocity.
 */
export function recommendedEffortForPulse(
  pulseKind: PulseKind,
  attemptCount: number,
  preferredEffort?: ReasoningEffort | null,
): ReasoningEffort {
  if (attemptCount > 0) return "high";
  if (preferredEffort) return preferredEffort;
  switch (pulseKind) {
    case "FISSION":
    case "ADJUDICATE":
    case "INTEGRATE":
      return "high";
    case "EXPLORE":
      return "high";
    case "IMPLEMENT":
      return "medium";
  }
}

/**
 * Gate 0 quantitative decomposability triage under delayed power-law scaling T(N) = t0 + W / N^lambda.
 * Avoids multi-agent setup overhead t0 when estimated single-agent horizon W < 3 * t0.
 */
export function evaluateGateZero(input: {
  requirement: string;
  repoPath?: string | null;
  verifyCommand?: string | null;
  setupMedianSec?: number;
}): GateZeroDecision {
  const footprint = scanRepoFootprint(input.repoPath);
  const detectedDomains = detectRequirementDomains(input.requirement, footprint);
  const estimatedSetupSec = Math.max(10, input.setupMedianSec ?? 25);

  const reqLen = input.requirement.trim().length;
  const isFullStack =
    detectedDomains.includes("frontend-ui") && detectedDomains.includes("backend-systems");
  const isDebug = detectedDomains.includes("repo-debug");
  const bulletCount = (input.requirement.match(/^[\s]*[-*0-9]+[.)]\s+/gm) ?? []).length;

  let estimatedWorkSec = 35;
  estimatedWorkSec += Math.min(180, Math.round(reqLen / 35));
  estimatedWorkSec += bulletCount * 14;
  if (footprint.fileCount > 0) {
    estimatedWorkSec += Math.min(240, Math.round(Math.sqrt(footprint.fileCount) * 10));
  }
  if (footprint.totalLoc > 2000) {
    estimatedWorkSec += Math.min(180, Math.round(Math.log10(footprint.totalLoc) * 28));
  }
  if (isFullStack) estimatedWorkSec += 110;

  if (
    estimatedWorkSec < 3 * estimatedSetupSec &&
    !isFullStack &&
    footprint.fileCount <= 6 &&
    bulletCount <= 3
  ) {
    return {
      action: "SINGLE_DIRECT",
      estimatedWorkSec,
      estimatedSetupSec,
      repoFileCount: footprint.fileCount,
      repoLoc: footprint.totalLoc,
      detectedDomains,
      reason: `Estimated single-agent horizon (${estimatedWorkSec}s) < 3× setup cost (${3 * estimatedSetupSec}s) on compact scope (${footprint.fileCount} files); routing directly to top-utility single profile.`,
    };
  }

  const isMultiModuleBuild =
    footprint.stubFileCount >= 4 ||
    (!isDebug &&
      /\b(implement all|from scratch|commit 0|all modules|entire library|rebuild)\b/i.test(
        input.requirement,
      ));

  if (isMultiModuleBuild) {
    return {
      action: "TEAM_AND",
      estimatedWorkSec: Math.max(estimatedWorkSec, footprint.stubCount * 2 + 180),
      estimatedSetupSec,
      repoFileCount: footprint.fileCount,
      repoLoc: footprint.totalLoc,
      detectedDomains,
      reason: `Multi-module engineering build (${footprint.stubFileCount} skeleton modules, ${footprint.stubCount} stubs across ${footprint.fileCount} files); freezing contracts and fanning out parallel AND builders.`,
    };
  }

  // Large brownfield repositories (>= 30 existing source files) exhibit tight cross-file coupling
  // (low parallel fission scaling factor lambda per Anthropic Figure 10): launch a t0=0s
  // heterogeneous OR tournament across uncorrelated models with 0ms deterministic Oracle preemption!
  if (footprint.fileCount >= 30) {
    return {
      action: "TEAM_OR",
      estimatedWorkSec,
      estimatedSetupSec: 0,
      repoFileCount: footprint.fileCount,
      repoLoc: footprint.totalLoc,
      detectedDomains,
      reason: `Large brownfield repository (${footprint.fileCount} files, ${footprint.totalLoc} LOC); routing to t0=0s heterogeneous OR tournament with 0ms deterministic Oracle first-to-pass preemption.`,
    };
  }

  if (isFullStack || (!isDebug && (bulletCount >= 4 || reqLen >= 900))) {
    return {
      action: "TEAM_AND",
      estimatedWorkSec,
      estimatedSetupSec,
      repoFileCount: footprint.fileCount,
      repoLoc: footprint.totalLoc,
      detectedDomains,
      reason: `Multi-dimensional deliverable (${detectedDomains.join(" + ")}, est. W=${estimatedWorkSec}s >= 3×t0); freezing shared contract and fanning out orthogonal AND work-stealing builders.`,
    };
  }

  if (isDebug && footprint.fileCount >= 15) {
    return {
      action: "TEAM_OR",
      estimatedWorkSec,
      estimatedSetupSec: 0,
      repoFileCount: footprint.fileCount,
      repoLoc: footprint.totalLoc,
      detectedDomains,
      reason: `Brownfield repository debugging (${footprint.fileCount} files, ${footprint.totalLoc} LOC); launching heterogeneous OR tournament with deterministic Oracle preemption.`,
    };
  }

  return {
    action: "TEAM_AND",
    estimatedWorkSec,
    estimatedSetupSec,
    repoFileCount: footprint.fileCount,
    repoLoc: footprint.totalLoc,
    detectedDomains,
    reason: `Large engineering horizon (est. W=${estimatedWorkSec}s, ${footprint.fileCount} files); decomposing via AND contract fission.`,
  };
}
