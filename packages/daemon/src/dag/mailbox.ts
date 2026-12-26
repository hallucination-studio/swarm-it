import { MAX_MAILBOX_HOPS, type SendMailboxMessageRequest } from "@swarm-it/protocol";
import type { SwarmDatabase } from "../db/index.js";

export class MailboxHopLimitError extends Error {
  constructor(hopCount: number) {
    super(`Mailbox hopCount must be an integer from 0 to ${MAX_MAILBOX_HOPS}, got ${hopCount}`);
    this.name = "MailboxHopLimitError";
  }
}

export class MailboxService {
  constructor(private readonly db: SwarmDatabase) {}

  sendMessage(teamId: string, request: SendMailboxMessageRequest) {
    const hops = request.hopCount ?? 0;
    if (!Number.isInteger(hops) || hops < 0 || hops > MAX_MAILBOX_HOPS) {
      throw new MailboxHopLimitError(hops);
    }
    return this.db.createMailboxMessage(teamId, request);
  }

  listMessages(teamId: string, toMemberId?: string) {
    return this.db.listMailboxMessages(teamId, toMemberId);
  }

  markDelivered(id: string) {
    return this.db.markMailboxMessageDelivered(id);
  }
}
