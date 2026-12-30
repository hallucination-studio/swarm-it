import { readdirSync, statSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";
import type { ProposedSlice } from "@swarm-it/protocol";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  "coverage",
  "venv",
  ".venv",
  "__pycache__",
  "target",
  "vendor",
  ".swarm-it",
  "tests",
  "test",
  "unit_tests",
  "__tests__",
  "e2e",
  "docs",
  "doc",
  "examples",
]);

const CODE_EXTS = new Set([".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".go", ".rs"]);

function listRepoSourceFiles(rootDir: string, maxFiles = 1200): string[] {
  const results: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!CODE_EXTS.has(ext)) continue;
      const fullPath = join(dir, entry.name);
      try {
        if (statSync(fullPath).size > 512_000) continue;
      } catch {
        continue;
      }
      results.push(relative(rootDir, fullPath).replace(/\\/g, "/"));
    }
  }
  return results;
}

export interface ParsedTestFailure {
  testFile: string;
  samples: string[];
}

/**
 * Generically extracts failing test files and sample failure lines from pytest,
 * Jest/Vitest, or Go test output without repo-specific hardcoding.
 */
export function parseFailingTestFiles(output: string): ParsedTestFailure[] {
  const map = new Map<string, string[]>();
  const add = (file: string, line: string) => {
    const clean = file.trim().replace(/^\.\/+/, "");
    if (!clean || clean.includes("..")) return;
    const list = map.get(clean) ?? [];
    if (list.length < 6 && line.trim()) {
      list.push(line.trim().slice(0, 220));
    }
    map.set(clean, list);
  };

  for (const raw of output.split(/\r?\n/)) {
    const pytestMatch = /^(?:FAILED|ERROR)\s+([^\s:]+)(?:::[^\s]+)?(?:\s*[-–]\s*(.*))?$/.exec(raw);
    if (pytestMatch?.[1] && /\.(py)$/.test(pytestMatch[1])) {
      add(pytestMatch[1], raw);
      continue;
    }
    const jsMatch = /^\s*FAIL\s+([^\s:]+\.(?:test|spec)\.[a-z0-9]+)\b(.*)$/i.exec(raw);
    if (jsMatch?.[1]) {
      add(jsMatch[1], raw);
      continue;
    }
  }

  return [...map.entries()].map(([testFile, samples]) => ({ testFile, samples }));
}

function normalizePathKey(relPath: string): string {
  return relPath
    .replace(/\.[^.]+$/, "")
    .replace(/[\/\\]+/g, "_")
    .replace(/[^a-z0-9_]+/gi, "_")
    .toLowerCase();
}

function matchTestFileToSource(testFile: string, sourceFiles: readonly string[]): string | null {
  const ext = extname(testFile).toLowerCase();
  const base = basename(testFile, ext)
    .replace(/^test_/, "")
    .replace(/\.(?:test|spec)$/i, "")
    .toLowerCase();
  if (!base) return null;

  let bestFile: string | null = null;
  let bestScore = 0;

  for (const src of sourceFiles) {
    const srcExt = extname(src).toLowerCase();
    if (ext === ".py" && srcExt !== ".py") continue;
    if (ext !== ".py" && srcExt === ".py") continue;

    const srcKey = normalizePathKey(src);
    const srcStem = basename(src, srcExt).toLowerCase();

    let score = 0;
    if (srcKey === base) {
      score = 100;
    } else if (srcKey.endsWith(`_${base}`)) {
      score = 92;
    } else if (base.endsWith(`_${srcKey}`)) {
      score = 88;
    } else if (srcStem === base) {
      score = 80;
    } else if (srcStem.length >= 4 && base.endsWith(`_${srcStem}`)) {
      score = 65;
    } else if (base.length >= 5 && srcKey.includes(base)) {
      score = 50;
    }

    if (score > bestScore) {
      bestScore = score;
      bestFile = src;
    }
  }

  return bestScore >= 65 ? bestFile : null;
}

function buildTargetedTestCommand(verifyCommand: string | null | undefined, testFiles: readonly string[]): string | null {
  const cmd = verifyCommand?.trim();
  if (!cmd || testFiles.length === 0) return null;
  const pytestMatch = /^(.*?pytest(?:\s+--timeout=\d+)?)\s+\S+/.exec(cmd);
  if (pytestMatch?.[1]) {
    return `${pytestMatch[1]} ${testFiles.join(" ")} -q --tb=short`;
  }
  return null;
}

/**
 * When a merged AND node fails its integration Oracle across >= 2 distinct,
 * non-overlapping source modules, partition the failing suites into 2-4 disjoint
 * parallel repair slices so builders fix subsystems concurrently rather than
 * bottlenecking inside a single serial INTEGRATE pulse.
 */
export function planParallelRepairSlices(input: {
  worktreePath: string;
  oracleOutput: string;
  verifyCommand?: string | null;
  maxSlices?: number;
}): ProposedSlice[] {
  const failures = parseFailingTestFiles(input.oracleOutput);
  if (failures.length < 2) return [];

  const sourceFiles = listRepoSourceFiles(input.worktreePath);
  if (sourceFiles.length === 0) return [];

  // Group failing test files by their unique matched source file
  const bySource = new Map<string, ParsedTestFailure[]>();
  for (const f of failures) {
    const matched = matchTestFileToSource(f.testFile, sourceFiles);
    if (!matched) continue;
    const list = bySource.get(matched) ?? [];
    list.push(f);
    bySource.set(matched, list);
  }

  const distinctClusters = [...bySource.entries()].sort(
    (a, b) => b[1].reduce((s, x) => s + x.samples.length, 0) - a[1].reduce((s, x) => s + x.samples.length, 0),
  );
  if (distinctClusters.length < 2) return [];

  const maxSlices = Math.max(2, Math.min(4, input.maxSlices ?? 4));
  const buckets: Array<{ srcFiles: string[]; failures: ParsedTestFailure[] }> = Array.from(
    { length: Math.min(maxSlices, distinctClusters.length) },
    () => ({ srcFiles: [], failures: [] }),
  );

  // Round-robin balance heaviest failing clusters across parallel repair slices
  distinctClusters.forEach(([srcFile, fails], idx) => {
    const bucket = buckets[idx % buckets.length]!;
    bucket.srcFiles.push(srcFile);
    bucket.failures.push(...fails);
  });

  return buckets
    .filter(b => b.srcFiles.length > 0)
    .map((bucket, idx) => {
      const testFiles = [...new Set(bucket.failures.map(f => f.testFile))];
      const targetedCmd = buildTargetedTestCommand(input.verifyCommand, testFiles);
      const failureBullets = bucket.failures
        .flatMap(f => f.samples.slice(0, 4).map(line => `- ${line}`))
        .slice(0, 14)
        .join("\n");
      const label = bucket.srcFiles.map(p => basename(p)).slice(0, 2).join(", ");
      return {
        key: `repair-${idx + 1}`,
        title: `Repair ${label}`,
        prompt: [
          `Fix the failing integration tests inside your assigned disjoint source file(s): ${bucket.srcFiles.join(", ")}.`,
          `Failing test suite(s): ${testFiles.join(", ")}`,
          failureBullets ? `Observed failures:\n${failureBullets}` : "",
          targetedCmd
            ? `Run \`${targetedCmd}\` locally to verify your fix, keep all edits strictly inside ${bucket.srcFiles.join(", ")} (do NOT edit test directories), and call \`swarm-it deliver\` immediately once fixed.`
            : `Run the targeted failing test file(s) locally, keep all edits strictly inside ${bucket.srcFiles.join(", ")}, and call \`swarm-it deliver\` immediately once fixed.`,
        ].filter(Boolean).join("\n\n"),
        allowedPaths: bucket.srcFiles,
        forbiddenPaths: [],
        verifyCommand: null,
        domain: "repo-debug" as const,
        dependsOn: [],
      };
    });
}
