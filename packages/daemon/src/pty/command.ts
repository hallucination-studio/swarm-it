import { spawn } from "node:child_process";

// Run noninteractive checks without blocking webhook traffic. Stop the entire
// process group on timeout, including any children started by sh -c.
export function runCommand(
  command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const collect = (chunk: string) => { output = (output + chunk).slice(-8192); };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    function abort() {
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      }
    }
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", reject);
    child.once("close", (code, reason) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (code === 0) resolve(output);
      else reject(new Error("Command exited with " + (reason ?? code) + ": " + output.trim()));
    });
  });
}
