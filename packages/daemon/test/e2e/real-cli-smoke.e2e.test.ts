import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  RunDetailResponseSchema,
  WsEventEnvelopeSchema,
  type WsEventEnvelope,
} from "@swarm-it/protocol";
import { createDaemonServer, type DaemonServer } from "../../src/index.js";
import { shimCliPath, waitFor, webDistDir } from "./helpers.js";

const CODEX_BIN = "/opt/homebrew/bin/codex";
const AGY_BIN = "/Users/murphy/.local/bin/agy";
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };

function runGit(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=swarm-smoke", "-c", "user.email=smoke@swarm.local", ...args], {
    cwd,
    env: gitEnv,
    stdio: "pipe",
  });
}

async function runWrappedCli(
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [shimCliPath, "run", ...args], {
    cwd,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const timer = setTimeout(() => { child.kill("SIGTERM"); }, timeoutMs);
  const [code] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
  clearTimeout(timer);
  return { code, stdout, stderr };
}

describe.runIf(process.env.SWARM_REAL_CLI_SMOKE === "1")("Real CLI Automated Run Smoke", () => {
  const tempDirs: string[] = [];
  const daemons: DaemonServer[] = [];

  afterAll(async () => {
    for (const daemon of daemons) {
      await daemon.stop();
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupRepo(name: string) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), `swarm-real-${name}-`)));
    tempDirs.push(root);
    const repoDir = join(root, "repo");
    execFileSync("mkdir", ["-p", repoDir]);
    runGit(repoDir, "init", "-q", "-b", "main");
    writeFileSync(join(repoDir, "marker.txt"), "SWARM_SMOKE_NONCE=REAL_HOOK_42\n");
    runGit(repoDir, "add", ".");
    runGit(repoDir, "commit", "-qm", "initial marker");
    return repoDir;
  }

  it("wraps real codex CLI via swarm-it run with injected hooks and zero manual setup", async () => {
    expect(existsSync(CODEX_BIN)).toBe(true);
    const repoDir = setupRepo("codex");
    const daemon = createDaemonServer({
      port: 0,
      staticDir: webDistDir,
      gitOptions: { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
      adapterOptions: { shimCliPath },
    });
    daemons.push(daemon);
    const port = await daemon.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;
    daemon.adapters.get("codex").injectHooks(repoDir, { shimCliPath });

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const wsEvents: WsEventEnvelope[] = [];
    socket.on("message", raw => {
      wsEvents.push(WsEventEnvelopeSchema.parse(JSON.parse(raw.toString())));
    });
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "subscribe" }));

    try {
      const prompt = "Read marker.txt using a shell command and write its exact contents to output.txt, then stop.";
      const result = await runWrappedCli(
        [
          "--daemon", baseUrl,
          "--cli", "codex",
          "--repo", repoDir,
          "--requirement", prompt,
          "--",
          CODEX_BIN,
          "exec",
          "--dangerously-bypass-approvals-and-sandbox",
          "--ephemeral",
          prompt,
        ],
        repoDir,
        120_000,
      );
      expect(result.code, `codex exited ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);

      const runs = daemon.db.listRuns();
      expect(runs).toHaveLength(1);
      const detail = RunDetailResponseSchema.parse(
        await (await fetch(`${baseUrl}/api/runs/${runs[0].id}`)).json(),
      );
      expect(detail.run.status).toBe("COMPLETED");
      expect(detail.run.progressPct).toBe(100);
      expect(detail.run.activeMemberCount).toBe(0);
      expect(readFileSync(join(repoDir, "output.txt"), "utf8")).toContain("REAL_HOOK_42");
      await waitFor(
        () => wsEvents.some(e => e.type === "run.updated" && e.run.status === "COMPLETED"),
        "WS COMPLETED event",
      );
    } finally {
      socket.close();
    }
  }, 150_000);

  it("wraps real agy CLI via swarm-it run with injected hooks and zero manual setup", async () => {
    expect(existsSync(AGY_BIN)).toBe(true);
    const repoDir = setupRepo("agy");
    const daemon = createDaemonServer({
      port: 0,
      staticDir: webDistDir,
      gitOptions: { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
      adapterOptions: { shimCliPath },
    });
    daemons.push(daemon);
    const port = await daemon.start(0);
    const baseUrl = `http://127.0.0.1:${port}`;
    daemon.adapters.get("agy").injectHooks(repoDir, { shimCliPath });

    const prompt = "Read marker.txt and write its exact contents to output.txt, then stop.";
    const result = await runWrappedCli(
      [
        "--daemon", baseUrl,
        "--cli", "agy",
        "--repo", repoDir,
        "--requirement", prompt,
        "--",
        AGY_BIN,
        "-p", prompt,
        "--no-server",
        "--model", "gemini-4-hydrogen-low",
        "--dangerously-skip-permissions",
        "--mode", "auto",
        "--new-project",
        "--print-timeout", "60s",
      ],
      repoDir,
      120_000,
    );

    expect(result.code, `agy exited ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
    const runs = daemon.db.listRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("COMPLETED");
    expect(readFileSync(join(repoDir, "output.txt"), "utf8")).toContain("REAL_HOOK_42");
  }, 150_000);
});
