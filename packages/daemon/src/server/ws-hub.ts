import type { IncomingMessage, Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { WsClientMessageSchema, type WsEventEnvelope } from "@swarm-it/protocol";
import type { PtySupervisor } from "../pty/index.js";

export function allowedOrigin(origin?: string) {
  return origin === undefined || origin === "tauri://localhost" ||
    /^https?:\/\/(localhost|127\.0\.0\.1|tauri\.localhost)(:\d+)?$/.test(origin);
}

interface Subscription {
  allTeams: boolean;
  teams: Set<string>;
}

export class WsHub {
  private readonly server: WebSocketServer;
  private readonly clients = new Map<WebSocket, Subscription>();

  constructor(server: Server, private readonly supervisor: PtySupervisor) {
    this.server = new WebSocketServer({
      server, path: "/ws", maxPayload: 1024 * 1024,
      verifyClient: ({ req }: { req: IncomingMessage }) => allowedOrigin(req.headers.origin),
    });
    // ws forwards HTTP listen failures. Fastify reports them to the start() caller.
    this.server.on("error", error => {
      if (server.listening) console.error("WebSocket server error", error);
    });
    this.server.on("connection", socket => {
      const sub: Subscription = { allTeams: false, teams: new Set() };
      this.clients.set(socket, sub);
      socket.on("close", () => this.clients.delete(socket));
      socket.on("error", () => socket.terminate());
      socket.on("message", data => {
        try {
          const message = WsClientMessageSchema.parse(JSON.parse(data.toString()));
          switch (message.type) {
            case "subscribe":
              if (message.teamId === undefined) sub.allTeams = true;
              else sub.teams.add(message.teamId);
              break;
            case "unsubscribe":
              if (message.teamId === undefined) sub.allTeams = false;
              else sub.teams.delete(message.teamId);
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
    const teamId = event.type === "probe.updated" ? undefined :
      event.type === "team.updated" ? event.team.id : event.teamId;
    const frame = JSON.stringify(event);
    for (const [socket, sub] of this.clients) {
      if (socket.readyState === WebSocket.OPEN && (teamId === undefined || sub.allTeams || sub.teams.has(teamId))) {
        socket.send(frame);
      }
    }
  }

  close() {
    for (const socket of this.clients.keys()) socket.terminate();
    this.server.close();
  }
}
