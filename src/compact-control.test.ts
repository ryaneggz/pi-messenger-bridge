import { chmodSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  COMPACT_ACKNOWLEDGEMENT,
  COMPACT_BUSY_ACKNOWLEDGEMENT,
  COMPACT_INVALID_ACKNOWLEDGEMENT,
  createCompactSocketNotifier,
  MAX_COMPACT_INSTRUCTIONS,
  parseCompactRequest,
  RemoteCompactController,
} from "./compact-control.js";
import type { ExternalMessage } from "./types.js";

function message(content: string, overrides: Partial<ExternalMessage> = {}): ExternalMessage {
  return {
    chatId: "C123",
    transport: "slack",
    content,
    username: "Ryan",
    userId: "U123",
    timestamp: new Date(0),
    messageId: "171.001",
    isGroupChat: true,
    threadId: "170.999",
    ...overrides,
  };
}

function harness(initiallyIdle = true) {
  let idle = initiallyIdle;
  const compact = vi.fn();
  const context = { compact, isIdle: () => idle };
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const disconnectTransport = vi.fn().mockResolvedValue(undefined);
  const notifySupervisor = vi.fn();
  const onError = vi.fn();
  const waitBeforeDisconnectRetry = vi.fn().mockResolvedValue(undefined);
  const controller = new RemoteCompactController({
    sendMessage,
    disconnectTransport,
    notifySupervisor,
    waitBeforeDisconnectRetry,
    onError,
  });
  controller.startSession(context as any);
  return {
    compact,
    context,
    controller,
    disconnectTransport,
    notifySupervisor,
    onError,
    sendMessage,
    waitBeforeDisconnectRetry,
    setIdle(value: boolean) {
      idle = value;
    },
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("remote compact grammar", () => {
  it.each([
    "compact session",
    "compact current session",
    "compact the current session",
    "COMPACT SESSION",
    "  Compact The Current Session  ",
  ])("accepts exact natural request %s", (text) => {
    expect(parseCompactRequest(text)).toEqual({ kind: "request" });
  });

  it("preserves valid custom instructions and counts Unicode code points", () => {
    expect(parseCompactRequest("/compact   retain decisions  ")).toEqual({
      kind: "request",
      customInstructions: "retain decisions",
    });
    expect(parseCompactRequest(`/compact ${"🧠".repeat(MAX_COMPACT_INSTRUCTIONS)}`)).toEqual({
      kind: "request",
      customInstructions: "🧠".repeat(MAX_COMPACT_INSTRUCTIONS),
    });
  });

  it("validates untrimmed custom instructions before any trimming", () => {
    for (const text of [
      "/compact \tfocus",
      "/compact focus\t",
      "/compact \nfocus",
      "/compact focus\r",
      "/compact \u007ffocus",
      "/compact focus\u0085",
    ]) {
      expect(parseCompactRequest(text)).toEqual({ kind: "reject", reason: "control-characters" });
    }
    expect(parseCompactRequest(`/compact ${" ".repeat(MAX_COMPACT_INSTRUCTIONS)}x`)).toEqual({
      kind: "reject",
      reason: "instructions-too-long",
    });
  });

  it.each([
    "please compact session",
    "compact",
    "compact  session",
    "compact session now",
    "/compact-now",
  ])("does not broaden the control grammar: %s", (text) => {
    expect(parseCompactRequest(text)).toEqual({ kind: "none" });
  });
});

describe("one-shot supervisor notifier", () => {
  it("rejects absent, relative, and malformed socket paths", () => {
    expect(createCompactSocketNotifier(undefined)).toBeUndefined();
    expect(createCompactSocketNotifier("relative.sock")).toBeUndefined();
    expect(createCompactSocketNotifier("/tmp/bad\0socket")).toBeUndefined();
  });

  it("connects once and writes exactly one completion byte", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-compact-socket-"));
    const path = join(dir, "signal.sock");
    const received: Buffer[] = [];
    const server = createServer((socket) => {
      socket.on("data", (chunk) => {
        received.push(Buffer.from(chunk));
        socket.end("A");
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    chmodSync(path, 0o600);

    const notify = createCompactSocketNotifier(path);
    expect(notify).toBeTypeOf("function");
    await notify?.();
    await notify?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(Buffer.concat(received)).toEqual(Buffer.from("C"));

    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });
});

describe("authenticated remote compact controller", () => {
  it("posts directly to the exact originating Slack chat/thread before compacting", async () => {
    const h = harness();
    const origin = message("/compact retain exact issue state");

    expect(await h.controller.handleAuthorizedMessage(origin)).toBe(true);
    expect(h.sendMessage).toHaveBeenCalledWith(origin, COMPACT_ACKNOWLEDGEMENT);
    expect(h.sendMessage.mock.invocationCallOrder[0]).toBeLessThan(h.compact.mock.invocationCallOrder[0]);
    expect(h.compact).toHaveBeenCalledWith({
      customInstructions: "retain exact issue state",
      onComplete: expect.any(Function),
      onError: expect.any(Function),
    });
  });

  it("never intercepts another transport", async () => {
    const h = harness();
    expect(await h.controller.handleAuthorizedMessage(message("compact session", { transport: "telegram" }))).toBe(false);
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(h.compact).not.toHaveBeenCalled();
  });

  it("does not compact, disconnect, or signal when Slack acknowledgement fails", async () => {
    const h = harness();
    h.sendMessage.mockRejectedValueOnce(new Error("chat.postMessage failed"));

    expect(await h.controller.handleAuthorizedMessage(message("compact session"))).toBe(true);
    expect(h.compact).not.toHaveBeenCalled();
    expect(h.disconnectTransport).not.toHaveBeenCalled();
    expect(h.notifySupervisor).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalledWith("Failed to acknowledge remote compaction", expect.any(Error));

    h.sendMessage.mockResolvedValue(undefined);
    await h.controller.handleAuthorizedMessage(message("compact session", { messageId: "171.002" }));
    expect(h.compact).toHaveBeenCalledOnce();
  });

  it("waits for an active prior turn to settle, independent of provider error/empty/tool turns", async () => {
    const h = harness(false);
    await h.controller.handleAuthorizedMessage(message("compact current session"));

    expect(h.sendMessage).toHaveBeenCalledWith(expect.any(Object), COMPACT_ACKNOWLEDGEMENT);
    expect(h.compact).not.toHaveBeenCalled();

    // No turn_end shape participates in the state machine. A provider error,
    // empty response, or tool-only response all converge on agent_settled.
    h.controller.agentSettled({ ...h.context, isIdle: () => false } as any);
    expect(h.compact).not.toHaveBeenCalled();
    h.setIdle(true);
    const eventCompact = vi.fn();
    const distinctEventContext = {
      compact: eventCompact,
      isIdle: () => true,
    };
    expect(distinctEventContext).not.toBe(h.context);
    h.controller.agentSettled(distinctEventContext as any);
    expect(h.compact).not.toHaveBeenCalled();
    expect(eventCompact).toHaveBeenCalledOnce();
  });

  it("serializes overlapping requests and arbitrary direct-next messages", async () => {
    const h = harness();
    let releaseAck: (() => void) | undefined;
    h.sendMessage.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        releaseAck = resolve;
      }),
    );

    const first = h.controller.handleAuthorizedMessage(message("compact session"));
    const overlap = h.controller.handleAuthorizedMessage(
      message("ordinary message arriving simultaneously", { chatId: "C999", threadId: "170.888", messageId: "171.002" }),
    );
    await flush();

    expect(h.sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({ chatId: "C999", threadId: "170.888" }), COMPACT_BUSY_ACKNOWLEDGEMENT);
    expect(await overlap).toBe(true);
    expect(h.compact).not.toHaveBeenCalled();

    releaseAck?.();
    await first;
    expect(h.compact).toHaveBeenCalledOnce();
  });

  it("rejects invalid custom instructions directly without entering Pi", async () => {
    const h = harness();
    const request = message("/compact \tfocus");
    expect(await h.controller.handleAuthorizedMessage(request)).toBe(true);
    expect(h.sendMessage).toHaveBeenCalledWith(request, COMPACT_INVALID_ACKNOWLEDGEMENT);
    expect(h.compact).not.toHaveBeenCalled();
  });

  it("closes Slack intake before signaling and blocks the direct-next-message race", async () => {
    const h = harness();
    let finishDisconnect: (() => void) | undefined;
    h.disconnectTransport.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        finishDisconnect = resolve;
      }),
    );
    await h.controller.handleAuthorizedMessage(message("compact session"));
    const callbacks = h.compact.mock.calls[0][0];

    callbacks.onComplete();
    const raced = await h.controller.handleAuthorizedMessage(
      message("next message", { chatId: "C456", threadId: "171.100", messageId: "171.101" }),
    );
    expect(raced).toBe(true);
    expect(h.disconnectTransport).toHaveBeenCalledWith("slack");
    expect(h.notifySupervisor).not.toHaveBeenCalled();
    expect(h.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: "C456" }), COMPACT_BUSY_ACKNOWLEDGEMENT);

    finishDisconnect?.();
    await flush();
    expect(h.notifySupervisor).toHaveBeenCalledOnce();
    expect(h.disconnectTransport.mock.invocationCallOrder[0]).toBeLessThan(h.notifySupervisor.mock.invocationCallOrder[0]);
  });

  it("retries Slack disconnect and sends no supervisor IPC until disconnect is confirmed", async () => {
    const h = harness();
    h.disconnectTransport
      .mockRejectedValueOnce(new Error("socket stop rejected"))
      .mockResolvedValueOnce(undefined);

    await h.controller.handleAuthorizedMessage(message("compact session"));
    h.compact.mock.calls[0][0].onComplete();
    await flush();
    await flush();

    expect(h.disconnectTransport).toHaveBeenCalledTimes(2);
    expect(h.waitBeforeDisconnectRetry).toHaveBeenCalledWith(1);
    expect(h.onError).toHaveBeenCalledWith(
      "Failed to disconnect transport after compaction (attempt 1/3)",
      expect.any(Error),
    );
    expect(h.notifySupervisor).toHaveBeenCalledOnce();
    expect(h.disconnectTransport.mock.invocationCallOrder[1]).toBeLessThan(
      h.notifySupervisor.mock.invocationCallOrder[0],
    );
  });

  it("never signals when every Slack disconnect attempt rejects", async () => {
    const h = harness();
    h.disconnectTransport.mockRejectedValue(new Error("still connected"));

    await h.controller.handleAuthorizedMessage(message("compact session"));
    h.compact.mock.calls[0][0].onComplete();
    await flush();
    await flush();

    expect(h.disconnectTransport).toHaveBeenCalledTimes(3);
    expect(h.notifySupervisor).not.toHaveBeenCalled();
  });

  it("re-arms after compact provider failure without disconnecting or signaling", async () => {
    const h = harness();
    await h.controller.handleAuthorizedMessage(message("compact session"));
    h.compact.mock.calls[0][0].onError(new Error("provider failed"));

    expect(h.disconnectTransport).not.toHaveBeenCalled();
    expect(h.notifySupervisor).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalledWith("Remote compaction failed", expect.any(Error));
    await h.controller.handleAuthorizedMessage(message("compact session", { messageId: "171.002" }));
    expect(h.compact).toHaveBeenCalledTimes(2);
  });

  it("ignores late completion and error callbacks after session replacement", async () => {
    const h = harness();
    await h.controller.handleAuthorizedMessage(message("compact session"));
    const oldCallbacks = h.compact.mock.calls[0][0];

    h.controller.shutdownSession();
    const replacementContext = { compact: h.compact, isIdle: () => true };
    h.controller.startSession(replacementContext as any);
    await h.controller.handleAuthorizedMessage(message("compact session", { messageId: "new" }));
    const newCallbacks = h.compact.mock.calls[1][0];

    oldCallbacks.onComplete();
    oldCallbacks.onError(new Error("late old error"));
    await flush();
    expect(h.disconnectTransport).not.toHaveBeenCalled();
    expect(h.notifySupervisor).not.toHaveBeenCalled();

    newCallbacks.onComplete();
    await flush();
    expect(h.disconnectTransport).toHaveBeenCalledOnce();
    expect(h.notifySupervisor).toHaveBeenCalledOnce();
  });
});
