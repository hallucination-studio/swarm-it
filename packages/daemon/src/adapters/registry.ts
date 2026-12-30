import { AgyAdapter } from "./agy.js";
import { CodexAdapter } from "./codex.js";
import { DshAdapter } from "./dsh.js";
import { GenericAdapter } from "./generic.js";
import { PiAdapter } from "./pi.js";
import type { CliAdapter } from "./types.js";

export class AdapterRegistry {
  private readonly adapters = new Map<string, CliAdapter>();

  constructor() {
    for (const adapter of [
      new CodexAdapter(),
      new AgyAdapter(),
      new DshAdapter(),
      new PiAdapter(),
      new GenericAdapter(),
    ]) {
      this.adapters.set(adapter.cliType, adapter);
    }
  }

  get(cliType: string): CliAdapter {
    const adapter = this.adapters.get(cliType);
    if (!adapter) throw new Error(`Unknown CLI type: ${cliType}`);
    return adapter;
  }
}
