import type {
  AgentProfile,
  CapabilityDomain,
  CliType,
  ModelCapabilityStat,
  PulseKind,
  ReasoningEffort,
} from "@swarm-it/protocol";
import { isAllowedModelForCli } from "./policy.js";

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
};

function sampleStandardNormal(rng: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

/**
 * Marsaglia & Tsang Gamma(shape, 1) sampler for exact Beta(alpha, beta) Thompson Sampling.
 */
function sampleGamma(shape: number, rng: () => number): number {
  if (shape < 1) {
    const u = Math.max(1e-9, rng());
    return sampleGamma(shape + 1, rng) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (let iter = 0; iter < 64; iter++) {
    const x = sampleStandardNormal(rng);
    let v = 1 + c * x;
    if (v <= 0) continue;
    v = v * v * v;
    const u = Math.max(1e-9, rng());
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return Math.max(1e-6, shape);
}

export function sampleBetaPosterior(
  alpha: number,
  beta: number,
  rng: () => number = Math.random,
): number {
  const a = Math.max(0.05, alpha);
  const b = Math.max(0.05, beta);
  const x = sampleGamma(a, rng);
  const y = sampleGamma(b, rng);
  return x / Math.max(1e-9, x + y);
}

export interface SelectProfileInput {
  profiles: readonly AgentProfile[];
  stats: readonly ModelCapabilityStat[];
  domain: CapabilityDomain;
  pulseKind: PulseKind;
  targetEffort: ReasoningEffort;
  attemptCount?: number;
  activeCountByProfile?: ReadonlyMap<string, number>;
  activeCountByCli?: ReadonlyMap<CliType, number>;
  degradedProfileIds?: ReadonlySet<string>;
  degradedClis?: ReadonlySet<CliType>;
  excludeProfileIds?: ReadonlySet<string>;
  preferDifferentCliFrom?: CliType;
  deterministic?: boolean;
  rng?: () => number;
}

export interface ScoredProfileChoice {
  profile: AgentProfile;
  utility: number;
  sampledPassProb: number;
  estimatedDurationMs: number;
}

function lookupEffectiveStat(
  profile: AgentProfile,
  domain: CapabilityDomain,
  statMap: ReadonlyMap<string, ModelCapabilityStat>,
): { alpha: number; beta: number; medianDurationMs: number; timeoutCount: number; sampleCount: number } {
  const exact = statMap.get(`${profile.id}::${domain}`);
  if (exact) return exact;

  // Related domain fallback before general prior
  const fallbackDomain: CapabilityDomain | null =
    domain === "architecture"
      ? "repo-debug"
      : domain === "verification"
        ? "backend-systems"
        : null;
  if (fallbackDomain) {
    const related = statMap.get(`${profile.id}::${fallbackDomain}`);
    if (related) return related;
  }

  const general = statMap.get(`${profile.id}::general`);
  if (general) return general;

  // Uninformative neutral prior (no hardcoded vendor stereotypes!)
  return {
    alpha: 2.0,
    beta: 1.0,
    medianDurationMs: 32_000,
    timeoutCount: 0,
    sampleCount: 0,
  };
}

function computeEffortAlignmentFactor(
  profileEffort: ReasoningEffort | null | undefined,
  targetEffort: ReasoningEffort,
  pulseKind: PulseKind,
  attemptCount: number,
): number {
  const actual = profileEffort ?? "medium";
  const diff = EFFORT_RANK[actual] - EFFORT_RANK[targetEffort];

  if (diff === 0) return 1.18;
  // For deep phases (FISSION/ADJUDICATE/EXPLORE/retry), under-thinking is penalized more than over-thinking
  if (pulseKind !== "IMPLEMENT" || attemptCount > 0) {
    return diff > 0 ? 1.05 : Math.max(0.55, 1.0 + diff * 0.22);
  }
  // For parallel first-attempt IMPLEMENT slices, excessive thinking slows down wall-clock convergence
  return diff < 0 ? 0.92 : Math.max(0.65, 1.0 - diff * 0.16);
}

/**
 * Empirical Contextual Bandit profile selector maximizing quality-per-wall-clock-second:
 *   Utility(p | d, phase) = p_tilde^gamma / (T_p50_sec)^eta * effortFactor * healthFactor * loadFactor
 */
export function rankProfilesForTask(input: SelectProfileInput): ScoredProfileChoice[] {
  const {
    profiles,
    stats,
    domain,
    pulseKind,
    targetEffort,
    attemptCount = 0,
    activeCountByProfile,
    activeCountByCli,
    degradedProfileIds,
    degradedClis,
    excludeProfileIds,
    preferDifferentCliFrom,
    deterministic = false,
    rng = Math.random,
  } = input;

  const eligible = profiles.filter(
    p =>
      p.enabled !== false &&
      isAllowedModelForCli(p.cliType, p.model) &&
      (!excludeProfileIds || !excludeProfileIds.has(p.id)),
  );
  const pool = eligible.length > 0
    ? eligible
    : profiles.filter(p => p.enabled !== false && isAllowedModelForCli(p.cliType, p.model));

  const statMap = new Map<string, ModelCapabilityStat>();
  for (const s of stats) {
    statMap.set(`${s.profileId}::${s.domain}`, s);
  }

  const isDeepPhase = targetEffort === "high" || targetEffort === "xhigh" || attemptCount > 0;
  const gamma = isDeepPhase ? 2.8 : 1.85;
  const eta = isDeepPhase ? 0.45 : 0.85;

  const scored: ScoredProfileChoice[] = [];
  for (const profile of pool) {
    const stat = lookupEffectiveStat(profile, domain, statMap);
    const meanProb = stat.alpha / Math.max(1e-6, stat.alpha + stat.beta);
    const sampledPassProb = deterministic
      ? meanProb
      : 0.65 * meanProb + 0.35 * sampleBetaPosterior(stat.alpha, stat.beta, rng);

    const durationSec = Math.max(4, stat.medianDurationMs / 1000);
    const effortFactor = computeEffortAlignmentFactor(
      profile.effort,
      targetEffort,
      pulseKind,
      attemptCount,
    );

    let healthFactor = 1.0;
    if (degradedProfileIds?.has(profile.id)) {
      healthFactor *= 0.06;
    } else if (degradedClis?.has(profile.cliType)) {
      healthFactor *= 0.25;
    }
    if (stat.timeoutCount > 0) {
      healthFactor *= Math.pow(0.7, Math.min(4, stat.timeoutCount));
    }

    const activeLoad = activeCountByProfile?.get(profile.id) ?? 0;
    const cliActiveLoad = activeCountByCli?.get(profile.cliType) ?? 0;
    const cliLoadPenalty = pulseKind === "IMPLEMENT" ? cliActiveLoad * 0.55 : cliActiveLoad * 0.15;
    const loadFactor = 1 / (1 + activeLoad * 0.22 + cliLoadPenalty);
    const diversityFactor =
      preferDifferentCliFrom && profile.cliType === preferDifferentCliFrom && pool.some(p => p.cliType !== preferDifferentCliFrom)
        ? 0.18
        : 1.0;

    const utility =
      (Math.pow(Math.max(0.02, sampledPassProb), gamma) / Math.pow(durationSec, eta)) *
      effortFactor *
      healthFactor *
      loadFactor *
      diversityFactor;

    scored.push({
      profile,
      utility,
      sampledPassProb,
      estimatedDurationMs: stat.medianDurationMs,
    });
  }

  scored.sort((a, b) => b.utility - a.utility);
  return scored;
}

export function selectBestProfile(input: SelectProfileInput): ScoredProfileChoice | null {
  const ranked = rankProfilesForTask(input);
  return ranked[0] ?? null;
}
