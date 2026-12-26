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
