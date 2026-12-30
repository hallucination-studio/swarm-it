import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { OracleResultSchema, type ContractSpec, type OracleResult } from "@swarm-it/protocol";
import { findOutOfScopePaths, type WorktreeManager } from "../worktree/index.js";

export interface RunOracleOptions {
  repoPath?: string | null;
  worktreePath?: string | null;
  baseRef?: string | null;
  contract: ContractSpec;
  verifyCommandOverride?: string | null;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  worktreeManager?: WorktreeManager;
}

function execShellVerify(
  command: string,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; output: string; timedOut: boolean }> {
  return new Promise(resolve => {
    const child = spawn("sh", ["-c", command], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let headOutput = "";
    let tailOutput = "";
    let truncated = false;
    let timedOut = false;
    const collect = (chunk: string | Buffer) => {
      const text = String(chunk);
      if (!truncated && headOutput.length < 12_000) {
        const room = 12_000 - headOutput.length;
        if (text.length <= room) {
          headOutput += text;
        } else {
          headOutput += text.slice(0, room);
          tailOutput = text.slice(room).slice(-12_000);
          truncated = true;
        }
      } else {
        truncated = true;
        tailOutput = (tailOutput + text).slice(-12_000);
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    }, timeoutMs);

    const combinedOutput = () =>
      truncated ? `${headOutput}\n...[truncated]...\n${tailOutput}` : headOutput;

    child.once("error", err => {
      clearTimeout(timer);
      resolve({
        exitCode: 127,
        output: `${combinedOutput()}\n${err.message}`.trim(),
        timedOut: false,
      });
    });

    child.once("close", code => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          exitCode: 124,
          output: `${combinedOutput()}\nOracle verification timed out after ${timeoutMs}ms.`.trim(),
          timedOut: true,
        });
      } else {
        resolve({
          exitCode: code ?? 1,
          output: combinedOutput().trim(),
          timedOut: false,
        });
      }
    });
  });
}

export async function runDeterministicOracle(options: RunOracleOptions): Promise<OracleResult> {
  const startMs = Date.now();
  const verifiedAt = new Date().toISOString();
  const {
    repoPath,
    worktreePath,
    baseRef,
    contract,
    verifyCommandOverride,
    timeoutMs = 120_000,
    env = process.env,
    worktreeManager,
  } = options;

  const command = (verifyCommandOverride ?? contract.verifyCommand ?? "").trim() || null;
  const cwd = worktreePath && existsSync(worktreePath)
    ? worktreePath
    : repoPath && existsSync(repoPath)
      ? repoPath
      : process.cwd();

  let violatedPaths: string[] = [];
  if (
    worktreeManager &&
    repoPath &&
    worktreePath &&
    baseRef &&
    existsSync(worktreePath) &&
    worktreeManager.isGitRepository(worktreePath) &&
    (contract.allowedPaths.length > 0 || contract.forbiddenPaths.length > 0 || contract.readOnly)
  ) {
    try {
      const changedFiles = worktreeManager.listChangedFiles(repoPath, worktreePath, baseRef);
      violatedPaths = contract.readOnly
        ? changedFiles
        : findOutOfScopePaths(changedFiles, contract.allowedPaths, contract.forbiddenPaths);
    } catch {
      // Non-git or unresolvable baseRef falls back to command verification.
    }
  }

  if (violatedPaths.length > 0) {
    return OracleResultSchema.parse({
      passed: false,
      command,
      exitCode: 126,
      output: `Contract file-scope violation: modified out-of-scope file(s): ${violatedPaths.join(", ")}`,
      violatedPaths,
      durationMs: Math.max(1, Date.now() - startMs),
      verifiedAt,
    });
  }

  if (!command) {
    return OracleResultSchema.parse({
      passed: true,
      command: null,
      exitCode: 0,
      output: "Contract scope audit passed (no external verifyCommand configured).",
      violatedPaths: [],
      durationMs: Math.max(1, Date.now() - startMs),
      verifiedAt,
    });
  }

  const execRes = await execShellVerify(command, cwd, timeoutMs, env);
  return OracleResultSchema.parse({
    passed: execRes.exitCode === 0,
    command,
    exitCode: execRes.exitCode,
    output: execRes.output || (execRes.exitCode === 0 ? "Verification command exited 0." : "Verification command failed."),
    violatedPaths: [],
    durationMs: Math.max(1, Date.now() - startMs),
    verifiedAt,
  });
}
