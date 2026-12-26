import { vi } from "vitest";

export class MockSocket {
  static instances: MockSocket[] = [];
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  send = vi.fn<(frame: string) => void>();
  constructor(readonly url: string) {
    MockSocket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(event: unknown) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  frames() {
    return this.send.mock.calls.map(([frame]) => JSON.parse(frame));
  }
}

export function mockSockets() {
  MockSocket.instances = [];
  vi.stubGlobal("WebSocket", MockSocket);
}
