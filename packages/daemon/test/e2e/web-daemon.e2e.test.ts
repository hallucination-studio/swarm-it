import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { RunListResponseSchema } from "@swarm-it/protocol";
import {
  desktopTauriConfPath,
  startBuiltDaemon,
  stopChild,
  waitFor,
  webDistDir,
  type StartedDaemon,
} from "./helpers.js";

const DEFAULT_CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolveOk, reject) => {
    const server = createServer();
    server.once("error", err => {
      reject(new Error(`Port 127.0.0.1:${port} is already in use (${err.message}). Stop any stale daemon before running E2E.`));
    });
    server.listen(port, "127.0.0.1", () => {
      server.close(closeErr => (closeErr ? reject(closeErr) : resolveOk()));
    });
  });
}

class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();

  private constructor(
    readonly chrome: ChildProcess,
    readonly ws: WebSocket,
  ) {
    ws.on("message", raw => {
      const msg = JSON.parse(raw.toString()) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
        else entry.resolve(msg.result);
      }
    });
  }

  static async launch(chromeBin: string, userDataDir: string): Promise<CdpClient> {
    const chrome = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let stderr = "";
    const browserWsUrl = await new Promise<string>((resolveUrl, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for Chrome DevTools URL. stderr:\n${stderr}`));
      }, 10_000);

      chrome.stderr.on("data", chunk => {
        const text = chunk.toString();
        stderr += text;
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (match) {
          clearTimeout(timer);
          resolveUrl(match[1]);
        }
      });

      chrome.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (code=${code}, signal=${signal}). stderr:\n${stderr}`));
      });
    });

    const cdpOrigin = new URL(browserWsUrl).origin.replace(/^ws:/, "http:");
    const targetsRes = await fetch(`${cdpOrigin}/json/list`);
    const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const pageTarget = targets.find(t => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      await stopChild(chrome);
      throw new Error(`No Chrome page target found in ${JSON.stringify(targets)}`);
    }

    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await once(ws, "open");
    const client = new CdpClient(chrome, ws);
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    return client;
  }

  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolveResult, reject) => {
      this.pending.set(id, {
        resolve: value => resolveResult(value as T),
        reject,
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Runtime.evaluate failed";
      throw new Error(msg);
    }
    return res.result?.value as T;
  }

  async close(): Promise<void> {
    for (const { reject } of this.pending.values()) {
      reject(new Error("CDP client closed"));
    }
    this.pending.clear();
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
    await stopChild(this.chrome);
  }
}

describe("Web UI (127.0.0.1:4318) & Desktop Consistency E2E", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "swarm-web-4318-e2e-"));
  let daemon: StartedDaemon | undefined;
  let cdp: CdpClient | undefined;

  afterAll(async () => {
    await cdp?.close();
    await stopChild(daemon?.child);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("renders non-blank Web UI on http://127.0.0.1:4318/ without --static-dir, accepts UI requirements, live-updates from webhooks, and matches Desktop frontendDist", async () => {
    const chromeBin = process.env.CHROME_BIN ?? DEFAULT_CHROME_BIN;
    expect(existsSync(chromeBin), `Headless Chrome binary not found at ${chromeBin}`).toBe(true);
    expect(existsSync(join(webDistDir, "index.html")), `Built web dist missing at ${webDistDir}`).toBe(true);

    // 1. Desktop consistency check: apps/desktop/src-tauri/tauri.conf.json -> apps/web/dist
    const tauriConf = JSON.parse(readFileSync(desktopTauriConfPath, "utf8")) as {
      build?: { frontendDist?: string };
    };
    expect(tauriConf.build?.frontendDist).toBe("../../web/dist");
    const resolvedDesktopDist = resolve(dirname(desktopTauriConfPath), tauriConf.build!.frontendDist!);
    expect(resolvedDesktopDist).toBe(webDistDir);
    const builtIndexHtml = readFileSync(join(webDistDir, "index.html"), "utf8");
    expect(builtIndexHtml).toContain('<div id="root"></div>');

    // 2. Ensure :4318 is free and start built daemon WITHOUT --static-dir to verify auto-detection
    await assertPortFree(4318);
    const dbPath = join(tempRoot, "daemon-4318.sqlite");
    daemon = await startBuiltDaemon({ dbPath, port: 4318 });
    expect(daemon.port).toBe(4318);

    const rootHttp = await fetch("http://127.0.0.1:4318/");
    expect(rootHttp.status).toBe(200);
    expect(await rootHttp.text()).toBe(builtIndexHtml);

    // 3. Open http://127.0.0.1:4318/ in real headless Google Chrome
    const chromeDataDir = join(tempRoot, "chrome-profile");
    cdp = await CdpClient.launch(chromeBin, chromeDataDir);
    await cdp.send("Page.navigate", { url: "http://127.0.0.1:4318/" });

    const getBodyText = () => cdp!.evaluate<string>("document.body ? document.body.innerText : ''");

    // Verify immediate non-blank empty state (zero legacy CRUD or waiting gate)
    const emptyText = await waitFor(async () => {
      const text = await getBodyText();
      return text.includes("Connected") && text.includes("Describe a Requirement") ? text : false;
    }, "initial Web UI Connected + Describe a Requirement on :4318");

    expect(emptyText).toContain("0% Overall Progress");
    expect(emptyText).toContain("0 Active Pulses");
    expect(emptyText).toContain("0 Total Tokens");
    expect(emptyText).not.toContain("Waiting for the swarm-it daemon");
    expect(emptyText).not.toContain("Create Team");
    expect(emptyText).not.toContain("Add Member");
    expect(emptyText).not.toContain("Create Task");
    expect(emptyText).not.toContain("Profiles & Calibration");

    // 4. Submit a requirement directly through the browser UI
    const requirementText = "Optimize multi-agent scaling and telemetry pipeline";
    const submitted = await cdp.evaluate<boolean>(`(() => {
      const select = document.querySelector('select[aria-label="CLI runner"]');
      const textarea = document.querySelector('textarea[aria-label="Requirement"]');
      const button = Array.from(document.querySelectorAll('button[type="submit"]'))
        .find(b => b.textContent && b.textContent.includes('Start Run'));
      if (!select || !textarea || !button) return false;

      const setSelectValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setSelectValue.call(select, 'generic');
      select.dispatchEvent(new Event('change', { bubbles: true }));

      const setTextareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setTextareaValue.call(textarea, ${JSON.stringify(requirementText)});
      textarea.dispatchEvent(new Event('input', { bubbles: true }));

      button.click();
      return true;
    })()`);
    expect(submitted).toBe(true);

    await waitFor(async () => {
      const text = await getBodyText();
      return text.includes(requirementText) && text.includes("QUEUED") ? text : false;
    }, "browser UI showing newly submitted QUEUED run");

    const runsRes = await fetch("http://127.0.0.1:4318/api/runs");
    const { runs } = RunListResponseSchema.parse(await runsRes.json());
    expect(runs).toHaveLength(1);
    const runId = runs[0].id;

    // 5. Inject external CLI webhooks spawning dynamic subagents, currentWork, progress & tokens
    async function postWebhook(payload: Record<string, unknown>) {
      const res = await fetch("http://127.0.0.1:4318/api/webhooks/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId, ...payload }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
    }

    await postWebhook({
      externalMemberId: "lead-cli",
      member: {
        name: "Orchestrator Lead",
        role: "LEAD",
        cliType: "codex",
        status: "ACTIVE",
        currentWork: "Decomposing auth & test tasks",
      },
      event: { kind: "member_spawn", summary: "Lead started" },
      usage: { inputTokens: 1000, outputTokens: 400 },
    });

    await postWebhook({
      externalMemberId: "worker-cli",
      parentExternalMemberId: "lead-cli",
      member: {
        name: "Router Worker",
        role: "WORKER",
        cliType: "codex",
        status: "TOOL_ACTIVE",
        currentTool: "edit_file",
        currentWork: "Refactoring webhook router",
      },
      progress: { progressPct: 65 },
      usage: { inputTokens: 1500, outputTokens: 500, cacheReadTokens: 300 },
    });

    await postWebhook({
      externalMemberId: "scout-cli",
      parentExternalMemberId: "lead-cli",
      member: {
        name: "Security Scout",
        role: "SCOUT",
        cliType: "agy",
        status: "ACTIVE",
        currentWork: "Auditing static asset headers",
      },
      usage: { inputTokens: 350, outputTokens: 200 },
    });

    // Verify live DOM updates automatically (no page reload)
    const activeDomText = await waitFor(async () => {
      const text = await getBodyText();
      return text.includes("4,250 Total Tokens") && text.includes("Auditing static asset headers")
        ? text
        : false;
    }, "live DOM update from injected webhooks");

    expect(activeDomText).toContain("65%");
    expect(activeDomText).toContain("3 active / 3 pulses");
    expect(activeDomText).toContain("4,250 Total Tokens");
    expect(activeDomText).toContain("Input: 2,850");
    expect(activeDomText).toContain("Output: 1,100");
    expect(activeDomText).toContain("Cache Read: 300");
    expect(activeDomText).toContain("Orchestrator Lead");
    expect(activeDomText).toContain("Decomposing auth & test tasks");
    expect(activeDomText).toContain("Router Worker");
    expect(activeDomText).toContain("Refactoring webhook router");
    expect(activeDomText).toContain("Security Scout");
    expect(activeDomText).toContain("Auditing static asset headers");

    const progressVal = await cdp.evaluate<string | null>(
      "document.querySelector('[role=\"progressbar\"][aria-label=\"Overall Progress\"]')?.getAttribute('aria-valuenow') ?? null",
    );
    expect(progressVal).toBe("65");

    // 6. Complete run via webhook and verify live completion state in DOM
    await postWebhook({
      event: { kind: "run_complete", summary: "All checks green" },
      run: { status: "COMPLETED", summary: "All checks green" },
      progress: { progressPct: 100 },
    });

    const completedDomText = await waitFor(async () => {
      const text = await getBodyText();
      return text.includes("COMPLETED") && text.includes("0 active / 3 pulses") ? text : false;
    }, "live DOM completion update");

    expect(completedDomText).toContain("100%");
    expect(completedDomText).toContain("0 active / 3 pulses");
    expect(completedDomText).toContain("All checks green");
    const finalProgressVal = await cdp.evaluate<string | null>(
      "document.querySelector('[role=\"progressbar\"][aria-label=\"Overall Progress\"]')?.getAttribute('aria-valuenow') ?? null",
    );
    expect(finalProgressVal).toBe("100");
  }, 45_000);
});
