import { closeSync, mkdtempSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPACT_INVALID_ACKNOWLEDGEMENT } from "./compact-control.js";

const boltState = vi.hoisted(() => ({ apps: [] as any[] }));

vi.mock("@slack/bolt", () => {
  class App {
    messageHandler?: (args: any) => Promise<void>;
    readonly commands = new Map<string, (args: any) => Promise<void>>();
    readonly postMessage = vi.fn().mockResolvedValue({});
    readonly client = {
      auth: { test: vi.fn().mockResolvedValue({ user_id: "UBOT" }) },
      users: { info: vi.fn().mockResolvedValue({ user: { real_name: "Ryan" } }) },
      conversations: {
        info: vi.fn().mockImplementation(({ channel }: { channel: string }) =>
          Promise.resolve({ channel: { is_im: channel.startsWith("D"), name: channel } }),
        ),
      },
      chat: { postMessage: this.postMessage },
    };

    constructor() {
      boltState.apps.push(this);
    }

    command(name: string, handler: (args: any) => Promise<void>): void {
      this.commands.set(name, handler);
    }

    message(handler: (args: any) => Promise<void>): void {
      this.messageHandler = handler;
    }

    error(): void {}
    async start(): Promise<void> {}
    async stop(): Promise<void> {}
  }

  return { App, LogLevel: { WARN: "warn" } };
});

vi.mock("./config.js", () => ({
  loadConfig: () => ({
    slack: { botToken: "xoxb-test", appToken: "xapp-test" },
    autoConnect: true,
    auth: {
      trustedUsers: ["slack:U123"],
      channels: {
        C111: { enabled: true, mode: "all" },
        C222: { enabled: true, mode: "all" },
      },
    },
  }),
  saveConfig: vi.fn(),
}));

vi.mock("./lock.js", () => ({ acquireLock: () => true, releaseLock: vi.fn() }));

// Keep this integration focused on the real SlackProvider + TransportManager
// event path without loading optional native SDKs for unconfigured transports.
vi.mock("./transports/matrix.js", () => ({ MatrixProvider: class {} }));
vi.mock("./transports/whatsapp.js", () => ({ WhatsAppProvider: class {} }));
vi.mock("./transports/discord.js", () => ({ DiscordProvider: class {} }));
vi.mock("./transports/telegram.js", () => ({ TelegramProvider: class {} }));

import registerBridge from "./index.js";

type Handler = (event: any, context: any) => unknown;

function extensionHarness() {
  const handlers = new Map<string, Handler[]>();
  const sendUserMessage = vi.fn();
  const pi = {
    on(name: string, handler: Handler) {
      const registered = handlers.get(name) ?? [];
      registered.push(handler);
      handlers.set(name, registered);
    },
    registerCommand: vi.fn(),
    sendUserMessage,
  };
  registerBridge(pi as any);

  const compact = vi.fn();
  const ui = {
    notify: vi.fn(),
    setWidget: vi.fn(),
  };
  const context = {
    compact,
    isIdle: () => true,
    ui,
  };

  async function emit(name: string, event: any = {}, eventContext: any = context): Promise<void> {
    for (const handler of handlers.get(name) ?? []) {
      await handler(event, eventContext);
    }
  }

  return { compact, context, emit, sendUserMessage, ui };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function inbound(app: any, message: { channel: string; text: string; ts: string; thread_ts?: string }) {
  await app.messageHandler?.({ message: { user: "U123", ...message }, client: app.client });
  await flush();
}

function assistant(text: string) {
  return { message: { role: "assistant", content: [{ type: "text", text }] } };
}

let notifierFd: number | undefined;

beforeEach(() => {
  boltState.apps.length = 0;
  const dir = mkdtempSync(join(tmpdir(), "bridge-index-test-"));
  notifierFd = openSync(join(dir, "compact-signal"), "w");
  process.env.PI_MSG_BRIDGE_COMPACT_FD = String(notifierFd);
});

afterEach(() => {
  delete process.env.PI_MSG_BRIDGE_COMPACT_FD;
  if (notifierFd !== undefined) {
    try {
      closeSync(notifierFd);
    } catch {
      // The one-shot notifier closes its descriptor after successful compact.
    }
  }
  notifierFd = undefined;
});

describe("real extension remote-turn path", () => {
  it("holds each production queue item through agent_settled across overlapping chats and threads", async () => {
    const h = extensionHarness();
    await h.emit("session_start", { reason: "startup" });
    await flush();
    const app = boltState.apps[0];
    expect(app).toBeDefined();

    const first = inbound(app, { channel: "C111", text: "first request", ts: "101.1", thread_ts: "100.1" });
    const second = inbound(app, { channel: "C222", text: "second request", ts: "202.2", thread_ts: "200.2" });
    await flush();

    expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(h.sendUserMessage).toHaveBeenCalledWith(
      "[📱 @Ryan via slack]: first request",
      { deliverAs: "followUp" },
    );

    await h.emit("turn_end", assistant("first reply"));
    expect(app.postMessage).toHaveBeenCalledWith({
      channel: "C111",
      text: "first reply",
      thread_ts: "100.1",
    });

    await h.emit("agent_settled", {}, { ...h.context });
    await first;
    await flush();
    expect(h.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(h.sendUserMessage).toHaveBeenLastCalledWith(
      "[📱 @Ryan via slack]: second request",
      { deliverAs: "followUp" },
    );

    await h.emit("turn_end", assistant("second reply"));
    expect(app.postMessage).toHaveBeenCalledWith({
      channel: "C222",
      text: "second reply",
      thread_ts: "200.2",
    });
    await h.emit("agent_settled", {}, { ...h.context });
    await second;
    await h.emit("session_shutdown", { reason: "quit" });
  });

  it.each([
    ["leading C0", "/compact \tfocus"],
    ["trailing C0", "/compact focus\n"],
    ["leading DEL", "/compact \u007ffocus"],
    ["trailing C1", "/compact focus\u0085"],
  ])("preserves raw Slack text so compact control rejects %s", async (_label, text) => {
    const h = extensionHarness();
    await h.emit("session_start", { reason: "startup" });
    await flush();
    const app = boltState.apps[0];

    await inbound(app, { channel: "C111", text, ts: "303.3", thread_ts: "300.3" });

    expect(h.sendUserMessage).not.toHaveBeenCalled();
    expect(h.compact).not.toHaveBeenCalled();
    expect(app.postMessage).toHaveBeenCalledWith({
      channel: "C111",
      text: COMPACT_INVALID_ACKNOWLEDGEMENT,
      thread_ts: "300.3",
    });
    await h.emit("session_shutdown", { reason: "quit" });
  });
});
