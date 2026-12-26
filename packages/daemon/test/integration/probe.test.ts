import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type ProbeContext } from "../../src/index.js";
import { fixture } from "./fixture.js";

it.each([
  ["VERIFIED", "T2_BUILDER", true, true],
  ["TOOL_UNSTABLE", "T3_SCOUT", false, true],
  ["HOOK_BROKEN", null, true, false],
] as const)("classifies %s and broadcasts to clients with no team subscriptions", async (status, tier, editOk, hookOk) => {
  let context: ProbeContext;
  const { api, daemon, connect } = fixture({
    async probeExecutor(input) {
      context = input;
      const { cwd, env, nonce, memberId } = input;
      const path = "/webhooks/lifecycle/" + memberId;
      const payload = (hook_event_name: string, fields = {}) => ({
        cliType: "codex", rawPayload: { hook_event_name, ...fields },
      });
      await api("POST", path, payload("SessionStart"), 401, "wrong");
      await api("POST", path, payload("SessionStart"), 200, env.SWARM_TOKEN);
      await api("POST", path, payload("PreToolUse", { tool_name: "read_file", tool_input: { path: "probe.txt" } }),
        200, env.SWARM_TOKEN);
      const contents = readFileSync(join(cwd, "probe.txt"), "utf8").trim();
      if (contents !== "SWARM_PROBE_NONCE=" + nonce || !existsSync(join(cwd, ".codex/hooks.json"))) {
        throw new Error("Missing probe setup");
      }
      if (editOk) writeFileSync(join(cwd, "result.json"), JSON.stringify({ nonce }));
      if (hookOk) await api("POST", path, payload("Stop"), 200, env.SWARM_TOKEN);
      return contents;
    },
  });
  const { events, flush } = await connect();
  const profile = await api("POST", "/profiles", {
    name: "Probe", binaryPath: "codex", cliType: "codex", tier: "T2_BUILDER", env: { CUSTOM: "value" },
  }, 201);
  const report = await api("POST", "/profiles/" + profile.id + "/probe");
  expect(report).toMatchObject({
    status, steps: { readOk: true, editOk, hookOk }, recommendedTier: tier, profileId: profile.id,
  });
  expect(report.error).toBeUndefined();
  expect(context!.timeoutMs).toBe(15000);
  expect(context!.env).toMatchObject({
    CUSTOM: "value", SWARM_CLI_TYPE: "codex", SWARM_MEMBER_ID: context!.memberId,
    SWARM_TOKEN: expect.stringMatching(/^[a-f0-9]{64}$/), PATH: expect.stringContaining("node_modules/.bin"),
    SWARM_WEBHOOK_URL: context!.env.SWARM_DAEMON_URL + "/api/webhooks/lifecycle/" + context!.memberId,
  });
  expect(daemon.db.getProfile(profile.id)).toMatchObject({
    probeDetails: report, probeStatus: status, lastProbedAt: report.probedAt,
    passRate: (1 + Number(editOk) + Number(hookOk)) / 3,
  });
  expect(daemon.db.getMember(context!.memberId)).toBeNull();
  expect(existsSync(context!.cwd)).toBe(false);
  await api("POST", "/webhooks/lifecycle/" + context!.memberId, {}, 404, context!.env.SWARM_TOKEN);
  await flush();
  expect(events).toMatchObject([{ type: "probe.updated", report, profile: { id: profile.id, probeStatus: status } }]);
});

it("enforces the probe deadline even if an executor ignores cancellation", async () => {
  let directory = "";
  const { api, setup } = fixture({ probeTimeoutMs: 25, probeExecutor({ cwd }) {
    directory = cwd;
    return new Promise<void>(() => {});
  } });
  const { profile } = await setup();
  const report = await api("POST", "/profiles/" + profile.id + "/probe");
  expect(report).toMatchObject({ status: "HOOK_BROKEN", error: expect.stringContaining("timed out") });
  expect(directory).toBeTruthy();
  expect(existsSync(directory)).toBe(false);
});

it("runs the configured executable with its environment and detects missing hooks", async () => {
  const { api } = fixture();
  const profile = await api("POST", "/profiles", {
    name: "Offline", binaryPath: "/bin/sh", cliType: "agy", tier: "T2_BUILDER",
    args: ["-c", 'test "$FLAG" = yes && test -n "$SWARM_TOKEN" && cp probe.txt result.json'],
    env: { FLAG: "yes" },
  }, 201);
  expect(await api("POST", "/profiles/" + profile.id + "/probe")).toMatchObject({
    status: "HOOK_BROKEN", steps: { readOk: true, editOk: true, hookOk: false },
  });
  await api("POST", "/profiles/missing/probe", undefined, 404);
});
