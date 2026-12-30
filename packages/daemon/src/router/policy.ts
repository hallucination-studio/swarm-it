import type { AgentProfile, CliType, ReasoningEffort } from "@swarm-it/protocol";
import { RequestError } from "../webhook/errors.js";

const FORBIDDEN_AGY_VENDOR_PATTERN = /(claude|anthropic|sonnet|opus|haiku)/i;
const ALLOWED_AGY_OFFICIAL_PATTERN = /^gemini(-|$)/i;

export const DEFAULT_AGY_FAST_MODEL = "gemini-4-hydrogen-medium";
export const DEFAULT_AGY_DEEP_MODEL = "gemini-4-neon-high";

/**
 * Policy guard: `agy` is strictly restricted to official Google Gemini models (`gemini-*`).
 * All Claude / Anthropic models on `agy` are unconditionally forbidden.
 */
export function isForbiddenAgyModel(model?: string | null): boolean {
  if (!model || !model.trim()) return false;
  const trimmed = model.trim();
  if (FORBIDDEN_AGY_VENDOR_PATTERN.test(trimmed)) return true;
  if (!ALLOWED_AGY_OFFICIAL_PATTERN.test(trimmed)) return true;
  return false;
}

export function isAllowedModelForCli(cliType: CliType, model?: string | null): boolean {
  if (cliType === "agy") {
    return !isForbiddenAgyModel(model);
  }
  return true;
}

export function assertAllowedCliModel(cliType: CliType, model?: string | null): void {
  if (!isAllowedModelForCli(cliType, model)) {
    throw new RequestError(
      `Model policy violation: CLI "agy" only permits official Google Gemini models (gemini-*); forbidden model "${model}" rejected.`,
      400,
    );
  }
}

export function assertAllowedProfiles(profiles?: readonly AgentProfile[]): void {
  if (!profiles) return;
  for (const profile of profiles) {
    assertAllowedCliModel(profile.cliType, profile.model);
  }
}

/**
 * Always resolves a concrete official Google Gemini model slug for `agy` so spawning
 * never relies on an implicit user config default that might point to a Claude model.
 */
export function resolveSafeAgyModel(
  requestedModel?: string | null,
  preferredEffort?: ReasoningEffort | null,
): string {
  assertAllowedCliModel("agy", requestedModel);
  if (requestedModel && requestedModel.trim()) {
    return requestedModel.trim();
  }
  if (preferredEffort === "high" || preferredEffort === "xhigh") {
    return DEFAULT_AGY_DEEP_MODEL;
  }
  if (preferredEffort === "low" || preferredEffort === "none") {
    return "gemini-4-hydrogen-low";
  }
  return DEFAULT_AGY_FAST_MODEL;
}
