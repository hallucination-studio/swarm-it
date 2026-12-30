import type { IncomingMessage, Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { WsClientMessageSchema, type WsEventEnvelope } from "@swarm-it/protocol";
import type { SwarmDatabase } from "../db/index.js";
import type { PtySupervisor } from "../pty/index.js";

export function allowedOrigin(origin?: string) {
  return origin === undefined || origin === "tauri://localhost" ||
    /^https?:\/\/(localhost|127\.0\.0\.1|tauri\.localhost)(:\d+)?$/.test(origin);
}

interface Subscription {
  allRuns: boolean;
  runs: Set<string>;
}

export class WsHub {
  private readonly server: WebSocketServer;
  private readonly clients = new Map<WebSocket, Subscription>();

  constructor(server: Server, private readonly supervisor: PtySupervisor, _db: SwarmDatabase) {
    this.server = new WebSocketServer({
      server,
      path: "/ws",
      maxPayload: 1024 * 1024,
      verifyClient: ({ req }: { req: IncomingMessage }) => allowedOrigin(req.headers.origin),
    });
    // ws forwards HTTP listen failures. Fastify reports them to the start() caller.
    this.server.on("error", error => {
      if (server.listening) console.error("WebSocket server error", error);
    });
    this.server.on("connection", socket => {
      const sub: Subscription = { allRuns: false, runs: new Set() };
      this.clients.set(socket, sub);
      socket.on("close", () => this.clients.delete(socket));
      socket.on("error", () => socket.terminate());
      socket.on("message", data => {
        try {
          const message = WsClientMessageSchema.parse(JSON.parse(data.toString()));
          switch (message.type) {
            case "subscribe": {
              // Pending output is already in the snapshot, even for overlapping subscriptions.
              this.clients.delete(socket);
              try {
                this.supervisor.flushPendingPtyData(message.runId);
              } finally {
                this.clients.set(socket, sub);
              }
              if (message.runId === undefined) sub.allRuns = true;
              else sub.runs.add(message.runId);
              for (const { runId, memberId, output } of this.supervisor.listBufferedMembers(message.runId)) {
                if (socket.readyState !== WebSocket.OPEN) break;
                socket.send(JSON.stringify({
                  type: "member.pty_snapshot",
                  runId,
                  memberId,
                  output,
                } satisfies WsEventEnvelope));
              }
              break;
            }
            case "unsubscribe":
              if (message.runId === undefined) sub.allRuns = false;
              else sub.runs.delete(message.runId);
              break;
            case "pty.input":
              this.supervisor.write(message.memberId, message.data);
              break;
            case "pty.resize":
              this.supervisor.resize(message.memberId, message.cols, message.rows);
              break;
            case "ping":
              socket.pong();
              break;
          }
        } catch {
          // Invalid frames and input racing a PTY exit do not end a subscription.
        }
      });
    });
  }

  broadcast(event: WsEventEnvelope) {
    const runId = event.type === "run.created" || event.type === "run.updated"
      ? event.run.id
      : event.runId;
    const frame = JSON.stringify(event);
    for (const [socket, sub] of this.clients) {
      if (socket.readyState === WebSocket.OPEN && (sub.allRuns || sub.runs.has(runId))) {
        socket.send(frame);
      }
    }
  }

  close() {
    for (const socket of this.clients.keys()) socket.terminate();
    this.server.close();
  }
}
