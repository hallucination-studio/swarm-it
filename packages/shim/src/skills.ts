import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { RunListResponseSchema } from "@swarm-it/protocol";
import {
  detectInstalledClis,
  ensureDaemonRunning,
  probeDaemonUrl,
  readDaemonStateFile,
  resolveDaemonEntryPath,
  resolveDefaultDbPath,
  resolveDesktopExecutable,
  resolveRepoRoot,
} from "./daemon-control.js";

export type SkillTargetName = "dsh" | "codex" | "anti" | "agents";

export const ALL_SKILL_TARGETS: readonly SkillTargetName[] = ["dsh", "codex", "anti", "agents"];

export interface SkillTargetLocation {
  target: SkillTargetName;
  label: string;
  scope: "user" | "project";
  skillDir: string;
  installed: boolean;
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function resolveBundledSkillSourceDir(): string {
  const repoSkill = resolve(PACKAGE_ROOT, "../../skills/swarm-it");
  if (existsSync(join(repoSkill, "SKILL.md"))) return repoSkill;
  const pkgSkill = resolve(PACKAGE_ROOT, "skills/swarm-it");
  if (existsSync(join(pkgSkill, "SKILL.md"))) return pkgSkill;
  throw new Error(`Bundled swarm-it skill directory not found (checked ${repoSkill})`);
}

export function resolveSkillTargetLocations(options: {
  targets?: readonly SkillTargetName[];
  projectDir?: string | null;
  env?: NodeJS.ProcessEnv;
} = {}): SkillTargetLocation[] {
  const env = options.env ?? process.env;
  const home = env.HOME?.trim() ? resolve(env.HOME.trim()) : homedir();
  const selected = options.targets && options.targets.length > 0 ? options.targets : ALL_SKILL_TARGETS;
  const projectRoot = options.projectDir ? resolve(options.projectDir) : null;

  const dshHome = env.DSH_HOME?.trim() ? resolve(env.DSH_HOME.trim()) : join(home, ".dsh");
  const codexHome = env.CODEX_HOME?.trim() ? resolve(env.CODEX_HOME.trim()) : join(home, ".codex");
  const antiSkillsRoot = env.AGY_SKILLS_DIR?.trim()
    ? resolve(env.AGY_SKILLS_DIR.trim())
    : join(home, ".gemini", "config", "skills");
  const agentsHome = env.DSH_AGENTS_HOME?.trim()
    ? resolve(env.DSH_AGENTS_HOME.trim())
    : join(home, ".agents");

  const locations: SkillTargetLocation[] = [];
  for (const target of selected) {
    if (projectRoot) {
      if (target === "dsh") {
        const skillDir = join(projectRoot, ".dsh", "skills", "swarm-it");
        locations.push({
          target,
          label: "DeepSeek Harness (project .dsh/skills)",
          scope: "project",
          skillDir,
          installed: existsSync(join(skillDir, "SKILL.md")),
        });
      } else if (target === "agents" || target === "anti" || target === "codex") {
        const folder = target === "codex" ? ".codex" : ".agents";
        const skillDir = join(projectRoot, folder, "skills", "swarm-it");
        if (!locations.some(l => l.skillDir === skillDir)) {
          locations.push({
            target,
            label: `${target} (project ${folder}/skills)`,
            scope: "project",
            skillDir,
            installed: existsSync(join(skillDir, "SKILL.md")),
          });
        }
      }
      continue;
    }

    const mapping: Record<SkillTargetName, { label: string; dir: string }> = {
      dsh: {
        label: "DeepSeek Harness (dsh)",
        dir: join(dshHome, "skills", "swarm-it"),
      },
      codex: {
        label: "Codex CLI (codex)",
        dir: join(codexHome, "skills", "swarm-it"),
      },
      anti: {
        label: "Antigravity (anti / agy)",
        dir: join(antiSkillsRoot, "swarm-it"),
      },
      agents: {
        label: "Universal Agent Skills (.agents)",
        dir: join(agentsHome, "skills", "swarm-it"),
      },
    };
    const item = mapping[target];
    locations.push({
      target,
      label: item.label,
      scope: "user",
      skillDir: item.dir,
      installed: existsSync(join(item.dir, "SKILL.md")),
    });
  }
  return locations;
}

function parseTargetsArg(raw?: string): SkillTargetName[] {
  if (!raw || raw.trim().toLowerCase() === "all") return [...ALL_SKILL_TARGETS];
  const out: SkillTargetName[] = [];
  for (const part of raw.split(",")) {
    const norm = part.trim().toLowerCase();
    if (!norm) continue;
    if (norm === "all") return [...ALL_SKILL_TARGETS];
    if (norm === "dsh" || norm === "deepseek" || norm === "deepseek-harness") out.push("dsh");
    else if (norm === "codex") out.push("codex");
    else if (norm === "anti" || norm === "agy" || norm === "antigravity") out.push("anti");
    else if (norm === "agents" || norm === ".agents") out.push("agents");
    else throw new Error(`Unknown skill target "${part}" (expected all, dsh, codex, anti, or agents)`);
  }
  return [...new Set(out)];
}

export function installSkills(options: {
  targets?: readonly SkillTargetName[];
  projectDir?: string | null;
  env?: NodeJS.ProcessEnv;
} = {}): SkillTargetLocation[] {
  const sourceDir = resolveBundledSkillSourceDir();
  const repoRoot = resolveRepoRoot();
  const locations = resolveSkillTargetLocations(options);

  for (const loc of locations) {
    if (resolve(loc.skillDir) === resolve(sourceDir)) {
      loc.installed = true;
      continue;
    }
    rmSync(loc.skillDir, { recursive: true, force: true });
    mkdirSync(dirname(loc.skillDir), { recursive: true });
    cpSync(sourceDir, loc.skillDir, { recursive: true });
    const bootstrapScript = join(loc.skillDir, "scripts", "bootstrap.sh");
    if (existsSync(bootstrapScript)) {
      chmodSync(bootstrapScript, 0o755);
    }
    if (repoRoot) {
      writeFileSync(join(loc.skillDir, ".repo-root"), `${repoRoot}\n`, "utf8");
    }
    loc.installed = true;
  }
  return locations;
}

export function uninstallSkills(options: {
  targets?: readonly SkillTargetName[];
  projectDir?: string | null;
  env?: NodeJS.ProcessEnv;
} = {}): SkillTargetLocation[] {
  const sourceDir = resolveBundledSkillSourceDir();
  const locations = resolveSkillTargetLocations(options);
  for (const loc of locations) {
    if (resolve(loc.skillDir) !== resolve(sourceDir) && existsSync(loc.skillDir)) {
      rmSync(loc.skillDir, { recursive: true, force: true });
    }
    loc.installed = existsSync(join(loc.skillDir, "SKILL.md"));
  }
  return locations;
}

export function linkCliBinaries(env: NodeJS.ProcessEnv = process.env): {
  binDir: string;
  linked: Array<{ name: string; linkPath: string; targetPath: string }>;
} {
  const home = env.HOME?.trim() ? resolve(env.HOME.trim()) : homedir();
  const binDir = env.SWARM_BIN_DIR?.trim()
    ? resolve(env.SWARM_BIN_DIR.trim())
    : join(home, ".local", "bin");
  mkdirSync(binDir, { recursive: true });

  const shimCli = resolve(PACKAGE_ROOT, "dist/cli.js");
  const daemonCli = resolveDaemonEntryPath(env);
  const pairs: Array<[string, string | null]> = [
    ["swarm-it", existsSync(shimCli) ? shimCli : null],
    ["swarm-it-hook", existsSync(shimCli) ? shimCli : null],
    ["swarm-it-daemon", daemonCli],
  ];

  const linked: Array<{ name: string; linkPath: string; targetPath: string }> = [];
  for (const [name, targetPath] of pairs) {
    if (!targetPath || !existsSync(targetPath)) continue;
    chmodSync(targetPath, 0o755);
    const linkPath = join(binDir, name);
    if (resolve(linkPath) === resolve(targetPath)) continue;
    const existing = lstatSync(linkPath, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() && resolve(dirname(linkPath), readlinkSync(linkPath)) === resolve(targetPath)) {
        linked.push({ name, linkPath, targetPath });
        continue;
      }
      rmSync(linkPath, { force: true });
    }
    symlinkSync(targetPath, linkPath);
    linked.push({ name, linkPath, targetPath });
  }

  return { binDir, linked };
}

export const SKILLS_USAGE = `Usage: swarm-it skills <install|status|uninstall> [options]

Options:
  --target <list>    Comma-separated targets: all | dsh | codex | anti | agents (default: all)
  --project [dir]    Install/inspect project-local skills (.dsh/skills, .agents/skills) in cwd or dir
  --json             Output JSON
  -h, --help         Show this help message`;

export async function runSkillsCli(options: {
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
} = {}): Promise<number> {
  const {
    args = [],
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
  } = options;

  try {
    const [action = "status", ...rest] = args;
    if (action === "-h" || action === "--help" || action === "help") {
      stdout.write(`${SKILLS_USAGE}\n`);
      return 0;
    }

    const { values, positionals } = parseArgs({
      args: rest,
      options: {
        target: { type: "string" },
        project: { type: "boolean" },
        "project-dir": { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${SKILLS_USAGE}\n`);
      return 0;
    }

    const targets = parseTargetsArg(values.target);
    const projectDir = values["project-dir"]
      ? resolve(cwd, values["project-dir"])
      : values.project
        ? resolve(cwd, positionals[0] ?? ".")
        : null;

    let locations: SkillTargetLocation[];
    if (action === "install") {
      locations = installSkills({ targets, projectDir, env });
    } else if (action === "uninstall" || action === "remove") {
      locations = uninstallSkills({ targets, projectDir, env });
    } else if (action === "status" || action === "list") {
      locations = resolveSkillTargetLocations({ targets, projectDir, env });
    } else {
      throw new Error(`Unknown skills subcommand "${action}"`);
    }

    if (values.json) {
      stdout.write(`${JSON.stringify({ action, locations }, null, 2)}\n`);
    } else {
      for (const loc of locations) {
        const badge = loc.installed ? "[INSTALLED]" : "[MISSING]  ";
        stdout.write(`${badge} ${loc.target.padEnd(7)} ${loc.label.padEnd(34)} -> ${loc.skillDir}\n`);
      }
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it skills: ${msg}\n`);
    return 1;
  }
}

export const SETUP_USAGE = `Usage: swarm-it setup [options]

Links swarm-it CLI binaries into ~/.local/bin, installs Agent Skills for dsh, codex, anti, and .agents,
and starts the shared persistent background daemon (~/.swarm-it/local.sqlite) for CLI & Desktop.

Options:
  --target <list>    Skill targets: all | dsh | codex | anti | agents (default: all)
  --no-daemon        Skip starting the background daemon
  --no-link          Skip symlinking binaries into ~/.local/bin
  --json             Output JSON
  -h, --help         Show this help message`;

export async function runSetupCli(options: {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
} = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values } = parseArgs({
      args,
      options: {
        target: { type: "string" },
        "no-daemon": { type: "boolean" },
        "no-link": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${SETUP_USAGE}\n`);
      return 0;
    }

    const targets = parseTargetsArg(values.target);
    const linkResult = values["no-link"] ? { binDir: null, linked: [] } : linkCliBinaries(env);
    const skills = installSkills({ targets, env });
    let daemonUrl: string | null = null;
    if (!values["no-daemon"]) {
      daemonUrl = await ensureDaemonRunning({ env, fetchImpl, autoStart: true });
    }
    const clis = detectInstalledClis(env);
    const dbPath = resolveDefaultDbPath(env);

    const payload = {
      ok: true,
      binDir: linkResult.binDir,
      linkedBinaries: linkResult.linked,
      skills,
      daemonUrl,
      dbPath,
      detectedClis: clis,
    };

    if (values.json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      if (linkResult.linked.length > 0) {
        stdout.write(`Linked CLI binaries in ${linkResult.binDir}: ${linkResult.linked.map(l => l.name).join(", ")}\n`);
      }
      stdout.write(`Installed swarm-it skill to ${skills.length} target(s): ${skills.map(s => s.target).join(", ")}\n`);
      if (daemonUrl) {
        stdout.write(`Shared Daemon & Desktop Store ready at ${daemonUrl} (DB: ${dbPath})\n`);
      }
      const activeClis = Object.entries(clis)
        .filter(([k, v]) => k !== "generic" && Boolean(v))
        .map(([k]) => k);
      stdout.write(`Detected coding CLIs: ${activeClis.length > 0 ? activeClis.join(", ") : "none (generic only)"}\n`);
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it setup: ${msg}\n`);
    return 1;
  }
}

export const DOCTOR_USAGE = `Usage: swarm-it doctor [--daemon <url>] [--json]`;

export async function runDoctorCli(options: {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  fetchImpl?: typeof fetch;
} = {}): Promise<number> {
  const {
    args = [],
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    fetchImpl = fetch,
  } = options;

  try {
    const { values } = parseArgs({
      args,
      options: {
        daemon: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    });

    if (values.help) {
      stdout.write(`${DOCTOR_USAGE}\n`);
      return 0;
    }

    const state = readDaemonStateFile(env);
    const daemonUrl = (
      values.daemon?.trim() ||
      env.SWARM_DAEMON_URL?.trim() ||
      state?.url ||
      "http://127.0.0.1:4318"
    ).replace(/\/+$/, "");
    const health = await probeDaemonUrl(daemonUrl, fetchImpl);
    const dbPath = state?.dbPath ?? resolveDefaultDbPath(env);
    const dbExists = existsSync(dbPath);
    const dbBytes = dbExists ? statSync(dbPath).size : 0;
    let recordedRuns = 0;
    if (health) {
      try {
        const res = await fetchImpl(`${daemonUrl}/api/runs`);
        if (res.ok) recordedRuns = RunListResponseSchema.parse(await res.json()).runs.length;
      } catch {
        // Ignore.
      }
    }

    const clis = detectInstalledClis(env);
    const skills = resolveSkillTargetLocations({ env });
    const desktopBinary = resolveDesktopExecutable();

    const report = {
      ok: Boolean(health) || Boolean(resolveDaemonEntryPath(env)),
      nodeVersion: process.version,
      daemon: {
        running: Boolean(health),
        url: daemonUrl,
        pid: health ? (state?.pid ?? null) : null,
        version: health?.version ?? null,
        uptimeMs: health?.uptimeMs ?? null,
      },
      storage: {
        dbPath,
        exists: dbExists,
        bytes: dbBytes,
        recordedRuns,
      },
      desktop: {
        binary: desktopBinary,
        ready: Boolean(desktopBinary),
      },
      clis,
      skills,
    };

    if (values.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout.write(`swarm-it doctor (Node ${report.nodeVersion})\n`);
      stdout.write(
        `  Daemon:  ${report.daemon.running ? `RUNNING at ${daemonUrl} (PID ${report.daemon.pid ?? "external"})` : `STOPPED (auto-starts on swarm-it start)`}\n`,
      );
      stdout.write(
        `  Storage: ${dbPath} (${dbExists ? `${Math.round(dbBytes / 1024)} KB, ${recordedRuns} run(s)` : "will initialize on first run"})\n`,
      );
      stdout.write(
        `  Desktop: ${desktopBinary ? `READY (${desktopBinary})` : "Web Console fallback via http://127.0.0.1:4318"}\n`,
      );
      const cliSummary = (["dsh", "codex", "agy", "pi"] as const)
        .map(k => `${k}=${clis[k] ? "yes" : "no"}`)
        .join("  ");
      stdout.write(`  CLIs:    ${cliSummary}\n`);
      const skillSummary = skills.map(s => `${s.target}=${s.installed ? "installed" : "missing"}`).join("  ");
      stdout.write(`  Skills:  ${skillSummary}\n`);
    }
    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    stderr.write(`swarm-it doctor: ${msg}\n`);
    return 1;
  }
}
