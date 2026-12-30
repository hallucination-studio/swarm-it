import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentProfile, CliType, ReasoningEffort } from "@swarm-it/protocol";
import { isAllowedModelForCli } from "./policy.js";

export function makeProfileId(
  cliType: CliType,
  model?: string | null,
  effort?: ReasoningEffort | null,
): string {
  const m = model?.trim() || "default";
  const e = effort || "medium";
  return `${cliType}:${m}:${e}`;
}

function detectCodexDefaultModel(home = homedir()): string {
  const configPath = join(home, ".codex", "config.toml");
  if (existsSync(configPath)) {
    try {
      const content = readFileSync(configPath, "utf8");
      const match = /^\s*model\s*=\s*"([^"]+)"/m.exec(content);
      if (match?.[1]?.trim()) return match[1].trim();
    } catch {
      // Fall back to verified local default.
    }
  }
  return "gpt-6.3-astra";
}

function listAuthenticatedPiModels(piBinary: string): Set<string> {
  const models = new Set<string>();
  try {
    const out = execFileSync(piBinary, ["--list-models"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("provider ")) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 2 && parts[0] && parts[1]) {
        models.add(`${parts[0]}/${parts[1]}`);
      }
    }
  } catch {
    // Fall back if --list-models cannot be queried.
  }
  return models;
}

function detectPiDefaultModel(piBinary: string, home = homedir()): string {
  const available = listAuthenticatedPiModels(piBinary);
  const settingsPath = join(home, ".pi", "agent", "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
        defaultProvider?: string;
        defaultModel?: string;
        model?: string;
      };
      const configured = parsed.defaultModel
        ? (parsed.defaultProvider && !parsed.defaultModel.includes("/")
            ? `${parsed.defaultProvider}/${parsed.defaultModel}`
            : parsed.defaultModel)
        : parsed.model;
      if (configured && (available.size === 0 || available.has(configured))) {
        return configured;
      }
    } catch {
      // Ignore malformed settings file.
    }
  }
  if (available.has("openai/gpt-6.2-sol")) return "openai/gpt-6.2-sol";
  if (available.has("openai/gpt-6.3-astra")) return "openai/gpt-6.3-astra";
  const first = [...available][0];
  return first ?? "openai/gpt-6.2-sol";
}

/**
 * Official Google Gemini candidates for `agy`.
 * Every candidate is checked against `isAllowedModelForCli("agy", model)` —
 * `claude-*` models are strictly excluded.
 */
const OFFICIAL_AGY_CANDIDATES: ReadonlyArray<{
  model: string;
  effort: ReasoningEffort;
  label: string;
  costWeight: number;
}> = [
  {
    model: "gemini-4-hydrogen-medium",
    effort: "medium",
    label: "AGY · Gemini 4 Hydrogen (Medium)",
    costWeight: 0.8,
  },
  {
    model: "gemini-helium-medium",
    effort: "medium",
    label: "AGY · Gemini Helium (Medium)",
    costWeight: 0.8,
  },
  {
    model: "gemini-4-neon-medium",
    effort: "medium",
    label: "AGY · Gemini 4 Neon (Medium)",
    costWeight: 1.2,
  },
  {
    model: "gemini-4-neon-high",
    effort: "high",
    label: "AGY · Gemini 4 Neon (High)",
    costWeight: 1.6,
  },
];

const PROFILE_CACHE_TTL_MS = 60_000;
const LOCAL_CLIS = ["codex", "agy", "dsh", "pi"] as const;
const profileCache = new Map<string, { expiresAt: number; profiles: AgentProfile[] }>();

export function clearProfileDiscoveryCache(): void {
  profileCache.clear();
}

export function discoverLocalProfiles(options: {
  resolveBinary: (cliType: CliType) => string | null;
  allowedClis?: readonly CliType[];
  hasCustomBinaryResolver?: boolean;
  homeDir?: string;
}): AgentProfile[] {
  const { resolveBinary, allowedClis, hasCustomBinaryResolver = false, homeDir = homedir() } = options;
  const binaries = new Map<CliType, string>();
  const paths = LOCAL_CLIS.map(cli => {
    const path = resolveBinary(cli) ?? "";
    binaries.set(cli, path);
    return path;
  });
  const key = JSON.stringify([
    homeDir,
    Boolean(hasCustomBinaryResolver),
    [...(allowedClis ?? [])].sort(),
    paths.join("|"),
  ]);

  function copyProfiles(profiles: AgentProfile[]): AgentProfile[] {
    // Custom entries store each CLI once. Restore caller order and any duplicates.
    if (hasCustomBinaryResolver && allowedClis?.length) {
      profiles = allowedClis.flatMap(cli => profiles.filter(p => p.cliType === cli));
    }
    return profiles.map(p => ({ ...p }));
  }

  const now = Date.now();
  const cached = profileCache.get(key);
  if (cached && cached.expiresAt > now) return copyProfiles(cached.profiles);
  for (const [oldKey, entry] of profileCache) {
    if (entry.expiresAt <= now) profileCache.delete(oldKey);
  }

  const cliFilter = allowedClis?.length ? new Set(allowedClis) : null;
  const profiles: AgentProfile[] = [];
  function cacheProfiles(): AgentProfile[] {
    profileCache.set(key, { expiresAt: Date.now() + PROFILE_CACHE_TTL_MS, profiles });
    return copyProfiles(profiles);
  }

  // In unit/integration tests using a custom mock binary resolver, keep lightweight mock profiles
  // so mock scripts are not passed real vendor model flags unless explicitly requested.
  if (hasCustomBinaryResolver) {
    for (const cli of cliFilter ?? LOCAL_CLIS) {
      if (cli !== "generic" && !binaries.get(cli)) continue;
      profiles.push({
        id: makeProfileId(cli, "default", "medium"),
        cliType: cli,
        model: null,
        effort: "medium",
        label: `${cli} (medium)`,
        enabled: true,
        costWeight: 1,
      });
      profiles.push({
        id: makeProfileId(cli, "default", "high"),
        cliType: cli,
        model: null,
        effort: "high",
        label: `${cli} (high)`,
        enabled: true,
        costWeight: 1.2,
      });
    }
    return cacheProfiles();
  }

  if ((!cliFilter || cliFilter.has("codex")) && binaries.get("codex")) {
    const codexModel = detectCodexDefaultModel(homeDir);
    profiles.push(
      {
        id: makeProfileId("codex", codexModel, "medium"),
        cliType: "codex",
        model: codexModel,
        effort: "medium",
        label: `Codex · ${codexModel} (Medium)`,
        enabled: true,
        costWeight: 1.0,
      },
      {
        id: makeProfileId("codex", codexModel, "high"),
        cliType: "codex",
        model: codexModel,
        effort: "high",
        label: `Codex · ${codexModel} (High)`,
        enabled: true,
        costWeight: 1.4,
      },
    );
  }

  if ((!cliFilter || cliFilter.has("agy")) && binaries.get("agy")) {
    for (const candidate of OFFICIAL_AGY_CANDIDATES) {
      if (!isAllowedModelForCli("agy", candidate.model)) continue;
      profiles.push({
        id: makeProfileId("agy", candidate.model, candidate.effort),
        cliType: "agy",
        model: candidate.model,
        effort: candidate.effort,
        label: candidate.label,
        enabled: true,
        costWeight: candidate.costWeight,
      });
    }
  }

  if ((!cliFilter || cliFilter.has("dsh")) && binaries.get("dsh")) {
    const dshModel = process.env.DSH_MODEL?.trim() || "deepseek-reasoner";
    profiles.push(
      {
        id: makeProfileId("dsh", dshModel, "medium"),
        cliType: "dsh",
        model: dshModel,
        effort: "medium",
        label: `DSH · ${dshModel} (Medium)`,
        enabled: true,
        costWeight: 0.9,
      },
      {
        id: makeProfileId("dsh", dshModel, "high"),
        cliType: "dsh",
        model: dshModel,
        effort: "high",
        label: `DSH · ${dshModel} (High)`,
        enabled: true,
        costWeight: 1.2,
      },
    );
  }

  const piBin = binaries.get("pi");
  if ((!cliFilter || cliFilter.has("pi")) && piBin) {
    const piModel = detectPiDefaultModel(piBin, homeDir);
    profiles.push(
      {
        id: makeProfileId("pi", piModel, "medium"),
        cliType: "pi",
        model: piModel,
        effort: "medium",
        label: `Pi · ${piModel} (Medium)`,
        enabled: true,
        costWeight: 1.0,
      },
      {
        id: makeProfileId("pi", piModel, "high"),
        cliType: "pi",
        model: piModel,
        effort: "high",
        label: `Pi · ${piModel} (High)`,
        enabled: true,
        costWeight: 1.3,
      },
    );
  }

  return cacheProfiles();
}
