import { mkdtempSync } from "node:fs";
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

  async function emit(name: string, event: any = {}, eventContext: any = context): Promise<any> {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      result = (await handler(event, eventContext)) ?? result;
    }
    return result;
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

function queuedUserMessage(sendUserMessage: ReturnType<typeof vi.fn>, call = 0) {
  const content = sendUserMessage.mock.calls[call]?.[0];
  expect(content).toBeTypeOf("string");
  return { role: "user", content, timestamp: Date.now() };
}

function visibleRemoteText(content: string): string {
  return content.replace(/\n\n<!-- pi-messenger-bridge-request:[0-9a-f]{64} -->$/, "");
}

beforeEach(() => {
  boltState.apps.length = 0;
  const dir = mkdtempSync(join(tmpdir(), "bridge-index-test-"));
  process.env.PI_MSG_BRIDGE_COMPACT_SOCKET = join(dir, "compact.sock");
});

afterEach(() => {
  delete process.env.PI_MSG_BRIDGE_COMPACT_SOCKET;
});

describe("real extension remote-turn path", () => {
  it("keeps a Slack arrival destination inactive until its user message starts", async () => {
    const h = extensionHarness();
    await h.emit("session_start", { reason: "startup" });
    await flush();
    const app = boltState.apps[0];
    expect(app).toBeDefined();

    await h.emit("turn_start", { turnIndex: 0, timestamp: Date.now() });
    await h.emit("message_start", assistant("local assistant streaming"));
    await h.emit("tool_execution_start", {
      toolCallId: "local-tool-1",
      toolName: "read",
      args: { path: "local-only" },
    });
    const remote = inbound(app, {
      channel: "C111",
      text: "queued during local tools",
      ts: "101.1",
      thread_ts: "100.1",
    });
    await flush();
    expect(h.sendUserMessage).toHaveBeenCalledOnce();

    // Slack arrived while a local assistant/tool turn was still active. Its
    // turn_end must remain local because the queued remote user message has not
    // begun yet.
    await h.emit("turn_end", assistant("local response"));
    expect(app.postMessage).not.toHaveBeenCalled();

    const user = queuedUserMessage(h.sendUserMessage);
    await h.emit("message_start", { message: user });
    const replacement = await h.emit("message_end", { message: user });
    expect(replacement.message.content).toBe(
      "[📱 @Ryan via slack]: queued during local tools",
    );
    expect(replacement.message.content).not.toContain("pi-messenger-bridge-request");

    await h.emit("turn_end", assistant("remote response"));
    expect(app.postMessage).toHaveBeenCalledExactlyOnceWith({
      channel: "C111",
      text: "remote response",
      thread_ts: "100.1",
    });
    await h.emit("agent_settled", {}, { ...h.context });
    await remote;
    await h.emit("session_shutdown", { reason: "quit" });
  });

  it("switches an active remote run to local steering without leaking or breaking FIFO", async () => {
    const h = extensionHarness();
    await h.emit("session_start", { reason: "startup" });
    await flush();
    const app = boltState.apps[0];

    const first = inbound(app, {
      channel: "C111",
      text: "remote before steer",
      ts: "111.1",
      thread_ts: "110.1",
    });
    await flush();
    const firstUser = queuedUserMessage(h.sendUserMessage);
    await h.emit("message_start", { message: firstUser });
    await h.emit("message_end", { message: firstUser });

    // Steering begins a new local user turn before the remote-owned queue item
    // settles. Its response must not inherit the still-recorded Slack target.
    await h.emit("message_start", {
      message: { role: "user", content: "local steer", timestamp: Date.now() },
    });
    await h.emit("turn_end", assistant("local steered response"));
    expect(app.postMessage).not.toHaveBeenCalled();

    await h.emit("agent_settled", {}, { ...h.context });
    await first;

    // Settling the shared run releases the production queue safely, and the
    // next remote request still activates and replies to its exact thread.
    const second = inbound(app, {
      channel: "C222",
      text: "remote after steer",
      ts: "222.2",
      thread_ts: "220.2",
    });
    await flush();
    expect(h.sendUserMessage).toHaveBeenCalledTimes(2);
    const secondUser = queuedUserMessage(h.sendUserMessage, 1);
    await h.emit("message_start", { message: secondUser });
    await h.emit("message_end", { message: secondUser });
    await h.emit("turn_end", assistant("later remote response"));
    expect(app.postMessage).toHaveBeenCalledExactlyOnceWith({
      channel: "C222",
      text: "later remote response",
      thread_ts: "220.2",
    });
    await h.emit("agent_settled", {}, { ...h.context });
    await second;
    await h.emit("session_shutdown", { reason: "quit" });
  });

  it("keeps a local follow-up local after posting a remote response", async () => {
    const h = extensionHarness();
    await h.emit("session_start", { reason: "startup" });
    await flush();
    const app = boltState.apps[0];

    const remote = inbound(app, {
      channel: "C111",
      text: "remote request",
      ts: "333.3",
      thread_ts: "330.3",
    });
    await flush();
    const remoteUser = queuedUserMessage(h.sendUserMessage);
    await h.emit("message_start", { message: remoteUser });
    await h.emit("message_end", { message: remoteUser });
    await h.emit("turn_end", assistant("remote response"));
    expect(app.postMessage).toHaveBeenCalledExactlyOnceWith({
      channel: "C111",
      text: "remote response",
      thread_ts: "330.3",
    });

    // Pi may consume a queued local follow-up before agent_settled. The
    // unresolved remote queue owner must not make this second turn remote.
    await h.emit("message_start", {
      message: { role: "user", content: "local follow-up", timestamp: Date.now() },
    });
    await h.emit("turn_end", assistant("local follow-up response"));
    expect(app.postMessage).toHaveBeenCalledTimes(1);

    await h.emit("agent_settled", {}, { ...h.context });
    await remote;
    await h.emit("session_shutdown", { reason: "quit" });
  });

  it("holds FIFO correlation for identical content across two chats and threads", async () => {
    const h = extensionHarness();
    await h.emit("session_start", { reason: "startup" });
    await flush();
    const app = boltState.apps[0];

    const first = inbound(app, { channel: "C111", text: "same request", ts: "101.1", thread_ts: "100.1" });
    const second = inbound(app, { channel: "C222", text: "same request", ts: "202.2", thread_ts: "200.2" });
    await flush();

    expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
    const firstUser = queuedUserMessage(h.sendUserMessage, 0);
    await h.emit("message_start", { message: firstUser });
    const firstReplacement = await h.emit("message_end", { message: firstUser });
    expect(firstReplacement.message.content).toBe("[📱 @Ryan via slack]: same request");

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
    const secondUser = queuedUserMessage(h.sendUserMessage, 1);
    expect(secondUser.content).not.toBe(firstUser.content);
    expect(visibleRemoteText(secondUser.content)).toBe(visibleRemoteText(firstUser.content));
    await h.emit("message_start", { message: secondUser });
    const secondReplacement = await h.emit("message_end", { message: secondUser });
    expect(secondReplacement.message.content).toBe("[📱 @Ryan via slack]: same request");

    await h.emit("turn_end", assistant("second reply"));
    expect(app.postMessage).toHaveBeenLastCalledWith({
      channel: "C222",
      text: "second reply",
      thread_ts: "200.2",
    });
    expect(app.postMessage).toHaveBeenCalledTimes(2);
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
