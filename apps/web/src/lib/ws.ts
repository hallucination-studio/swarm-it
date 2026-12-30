import { WsEventEnvelopeSchema, type WsClientMessage, type WsEventEnvelope } from "@swarm-it/protocol";

export type ConnectionStatus = "Connecting..." | "Connected" | "Disconnected";
type Listener = (event: WsEventEnvelope) => void;
type Options = {
  getWsUrl: () => string;
  waitForReady?: () => Promise<unknown>;
  onEvent?: Listener;
  onStatus?: (status: ConnectionStatus) => void;
  onError?: (error: unknown) => void;
};

export class SwarmWsClient {
  private socket?: WebSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private attempts = 0;
  private listeners = new Set<Listener>();
  private openListeners = new Set<() => void>();
  private subscriptions = new Set<string | undefined>();

  constructor(private options: Options) {
    if (options.onEvent) this.listeners.add(options.onEvent);
  }

  listen(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onOpen(listener: () => void) {
    this.openListeners.add(listener);
    return () => { this.openListeners.delete(listener); };
  }

  async connect() {
    if (this.socket) return;
    clearTimeout(this.retry);
    const generation = ++this.generation;
    this.options.onStatus?.("Connecting...");
    const reconnect = () => {
      if (generation !== this.generation) return;
      this.socket = undefined;
      this.retry = setTimeout(() => this.connect(), Math.min(500 * 2 ** this.attempts++, 10000));
      this.options.onStatus?.("Disconnected");
    };

    try {
      await this.options.waitForReady?.();
      if (generation !== this.generation) return;
      const socket = new WebSocket(this.options.getWsUrl());
      this.socket = socket;
      socket.onopen = () => {
        if (socket !== this.socket) return;
        this.attempts = 0;
        for (const runId of this.subscriptions) {
          this.send(runId === undefined ? { type: "subscribe" } : { type: "subscribe", runId });
        }
        this.options.onStatus?.("Connected");
        for (const listener of this.openListeners) listener();
      };
      socket.onmessage = ({ data }) => {
        if (socket !== this.socket || typeof data !== "string") return;
        let frame: unknown;
        try { frame = JSON.parse(data); } catch { return; }
        const result = WsEventEnvelopeSchema.safeParse(frame);
        if (result.success) for (const listener of this.listeners) listener(result.data);
      };
      socket.onerror = () => socket.close();
      socket.onclose = reconnect;
    } catch (error) {
      if (generation !== this.generation) return;
      this.options.onError?.(error);
      reconnect();
    }
  }

  send(message: WsClientMessage) {
    if (this.socket?.readyState !== 1) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  subscribe(runId?: string) {
    if (!this.subscriptions.has(runId)) {
      this.subscriptions.add(runId);
      this.send(runId === undefined ? { type: "subscribe" } : { type: "subscribe", runId });
    }
  }

  unsubscribe(runId?: string) {
    if (this.subscriptions.delete(runId)) {
      this.send(runId === undefined ? { type: "unsubscribe" } : { type: "unsubscribe", runId });
    }
  }

  disconnect() {
    this.generation++;
    clearTimeout(this.retry);
    this.socket?.close();
    this.socket = undefined;
    this.attempts = 0;
    this.options.onStatus?.("Disconnected");
  }
}
