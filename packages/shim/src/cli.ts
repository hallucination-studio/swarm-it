#!/usr/bin/env node
import { basename } from "node:path";
import { runHookCli } from "./hook.js";

const usage = `Usage: swarm-it hook [codex|agy|pi|generic]
       swarm-it-hook [codex|agy|pi|generic]`;
const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  console.log(usage);
  process.exitCode = 0;
} else if (args[0] === "hook") {
  process.exitCode = await runHookCli({ explicitCliType: args[1] });
} else if (basename(process.argv[1]) === "swarm-it-hook") {
  process.exitCode = await runHookCli({ explicitCliType: args[0] });
} else {
  console.error(usage);
  process.exitCode = 1;
}
