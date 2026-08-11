import { describe, expect, it, vi } from "vitest";
import type { ExternalMessage } from "../types.js";
import type { ITransportProvider } from "./interface.js";
import { TransportManager } from "./manager.js";

function external(messageId: string): ExternalMessage {
  return {
    chatId: "C123",
    transport: "slack",
    content: messageId,
    username: "Ryan",
    userId: "U123",
    timestamp: new Date(0),
    messageId,
    isGroupChat: true,
  };
}

class FakeTransport implements ITransportProvider {
  readonly type = "slack";
  readonly isConnected = true;
  private messageHandler: ((message: ExternalMessage) => void) | undefined;
  disconnect = vi.fn().mockResolvedValue(undefined);

  async connect(): Promise<void> {}
  async sendMessage(): Promise<void> {}
  async sendTyping(): Promise<void> {}
  onMessage(handler: (message: ExternalMessage) => void): void {
    this.messageHandler = handler;
  }
  onError(_handler: (error: Error) => void): void {}
  emit(message: ExternalMessage): void {
    this.messageHandler?.(message);
  }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("TransportManager authenticated inbound ordering", () => {
  it("serializes overlapping transport callbacks deterministically", async () => {
    const manager = new TransportManager();
    const transport = new FakeTransport();
    manager.addTransport(transport);
    const observed: string[] = [];
    let releaseFirst: (() => void) | undefined;
    manager.onMessage(async (message) => {
      observed.push(`start:${message.messageId}`);
      if (message.messageId === "one") {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      observed.push(`end:${message.messageId}`);
    });

    transport.emit(external("one"));
    transport.emit(external("two"));
    await flush();
    expect(observed).toEqual(["start:one"]);

    releaseFirst?.();
    await flush();
    expect(observed).toEqual(["start:one", "end:one", "start:two", "end:two"]);
  });

  it("disconnects only the requested transport", async () => {
    const manager = new TransportManager();
    const slack = new FakeTransport();
    const sibling = new FakeTransport();
    Object.defineProperty(sibling, "type", { value: "telegram" });
    manager.addTransport(slack);
    manager.addTransport(sibling);

    await manager.disconnectTransport("slack");
    expect(slack.disconnect).toHaveBeenCalledOnce();
    expect(sibling.disconnect).not.toHaveBeenCalled();
  });
});
