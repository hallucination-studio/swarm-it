import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function getShimCliPath(): string {
  return path.join(PACKAGE_ROOT, "dist", "cli.js");
}

export function getPiHookTemplatePath(): string {
  return path.join(PACKAGE_ROOT, "templates", "swarm-pi-hook.ts");
}

export * from "./hook.js";
export * from "./pi.js";
export * from "./run.js";
export * from "./emit.js";
export * from "./frontier.js";
export * from "./daemon-control.js";
export * from "./control.js";
export * from "./summary.js";
export * from "./skills.js";
