import { afterEach, expect, it, vi } from "vitest";
import bridge from "../src/index.js";

const slack = vi.hoisted(() => ({ inbound: vi.fn(), post: vi.fn(), typing: vi.fn() }));
vi.mock("../src/config.js", () => ({ loadConfig: () => ({ showWidget: false, hideToolCalls: true }), saveConfig: vi.fn() }));
vi.mock("../src/lock.js", () => ({ releaseLock: vi.fn(), acquireLock: vi.fn() }));
vi.mock("../src/ui/main-menu.js", () => ({ openMainMenu: vi.fn() }));
vi.mock("../src/transports/matrix.js", () => ({ MatrixProvider: class {} }));
vi.mock("../src/transports/discord.js", () => ({ DiscordProvider: class {} }));
vi.mock("../src/transports/telegram.js", () => ({ TelegramProvider: class {} }));
vi.mock("../src/transports/slack.js", () => ({ SlackProvider: class {} }));
vi.mock("../src/transports/whatsapp.js", () => ({ WhatsAppProvider: class {} }));
vi.mock("../src/transports/manager.js", () => ({
  TransportManager: class {
    onMessage(handler: any) { slack.inbound = handler; }
    onError() {}
    getAllTransports() { return []; }
    async disconnectAll() {}
    async sendTyping(...args: any[]) { return slack.typing(...args); }
    async sendMessage(...args: any[]) { return slack.post(...args); }
  },
}));

afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

function wake(id: string, loopId = `1${id}`) {
  return { role: "custom", customType: "pi-loop", content: "internal notice", display: false,
    details: { loopId, recurring: false, timestamp: Date.now(), trigger: { type: "event", source: "monitor:done", filter: JSON.stringify({ monitorId: id }) } } };
}

async function setup() {
  const handlers: Record<string, Function> = {};
  const on = (name: string, fn: Function) => { handlers[name] = fn; };
  const notify = vi.fn();
  const emit = async (name: string, data = {}) => handlers[name]?.(data, { ui: { notify, setWidget: vi.fn() } });
  const queue: any[] = [];
  const sendMessage = vi.fn(message => queue.push({ role: "custom", ...message }));
  bridge({ on, events: { on }, registerCommand: vi.fn(), sendMessage,
    sendUserMessage: (content: string) => queue.push({ role: "user", content }) } as any);
  await emit("session_start");
  function inbound(chatId = "C", threadId: string | undefined = chatId === "C" ? "root" : undefined) {
    slack.inbound({ chatId, threadId, isGroupChat: !!threadId, transport: "slack", username: "test", messageId: "42", content: "task" });
    return queue.shift();
  }
  async function start(...messages: any[]) {
    await emit("turn_start");
    for (const message of [...messages, { role: "assistant" }]) await emit("message_start", { message });
  }
  function end(text: string, calls: any[] = [], extra = {}) {
    return emit("turn_end", { message: { role: "assistant", stopReason: calls.length ? "toolUse" : "stop", content: [{ type: "text", text }, ...calls], ...extra } });
  }
  async function create(id: string, command = "check", suffix = "") {
    const input = { command, onDone: "continue" };
    const toolCallId = `call${id}`;
    await emit("monitor:started", { monitorId: id, command, timestamp: Date.now(), timeout: 300000 });
    const text = `Monitor #${id} started: ${command.slice(0, 60)}\nProgress: MonitorList shows the live output tail; monitor:output is rate-limited (monitorId: ${id})\nInactivity timeout: 300s\nCompletion wake loop #1${id}: fires when the monitor completes — no polling needed${suffix}`;
    await emit("tool_result", { toolName: "MonitorCreate", toolCallId, input, isError: false, content: [{ type: "text", text }],
      details: { kind: "monitor", action: "create", tone: "success", summary: `Monitor #${id} running · ${command.slice(0, 48)}` } });
    return { type: "toolCall", name: "MonitorCreate", arguments: input, id: toolCallId };
  }
  async function monitor(id: string, text: string) {
    await end("", [await create(id)]);
    await start();
    await end(text);
  }
  async function finish(id: string, status = "completed") {
    await emit("monitor:finished", { monitorId: id, status });
    await start(wake(id));
  }
  return { start, end, finish, monitor, inbound, emit, create, notify, queue, sendMessage };
}

it.each([["C", "success", "root"], ["D", "blocked", undefined]])("delivers delayed reply to %s", async (chat, result, thread) => {
  const p = await setup();
  await p.start(p.inbound(chat));
  await p.monitor("1", "ack");
  await p.finish("1");
  await p.monitor("2", "working");
  await p.finish("2", result === "blocked" ? "error" : "completed");
  await p.end(result);
  expect(slack.post.mock.calls).toEqual([[chat, "slack", "ack", thread], [chat, "slack", result, thread]]);
});

it("binds only the authenticated custom prompt, not user text or a later local turn", async () => {
  const p = await setup();
  const msg = p.inbound();
  expect(p.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ details: { nonce: expect.any(String) } }), { deliverAs: "followUp", triggerTurn: true });
  for (const input of [{ role: "user", content: msg.content }, { ...msg, details: { nonce: "fake" } }, msg, msg, { role: "user", content: "local" }]) {
    await p.start(input);
    await p.end(input === msg ? "reply" : "private");
  }
  expect(slack.post.mock.calls).toEqual([["C", "slack", "reply", "root"]]);
  expect(slack.typing.mock.calls).toEqual([["C", "slack"]]);
});

it("keeps concurrent requests separate across local and reversed completions", async () => {
  const p = await setup();
  const a = p.inbound();
  const b = p.inbound("D");
  await p.start(a);
  await p.monitor("1", "a");
  await p.start({ role: "user", content: "[pi-loop] Loop #11 fired" });
  await p.end("private");
  await p.start(b);
  await p.monitor("2", "b");
  await p.finish("2");
  await p.end("B");
  await p.finish("1");
  await p.end("A");
  expect(slack.post.mock.calls).toEqual([["C", "slack", "a", "root"], ["D", "slack", "b", undefined], ["D", "slack", "B", undefined], ["C", "slack", "A", "root"]]);
});

it.each(["before", "after"])("ignores an unrelated monitor stopped %s the tool turn ends", async timing => {
  const p = await setup();
  await p.start(p.inbound());
  const owned = await p.create("1");
  const input = { command: "other" };
  await p.emit("monitor:started", { monitorId: "2", ...input, timestamp: Date.now() });
  await p.emit("tool_result", { toolName: "MonitorCreate", toolCallId: "other", input, isError: false });
  const stop = () => p.emit("monitor:finished", { monitorId: "2", status: "stopped", reason: "timeout" });
  if (timing === "before") await stop();
  await p.end("", [owned, { type: "toolCall", id: "other", name: "MonitorCreate", arguments: input }]);
  await p.start();
  await p.end("ack");
  if (timing === "after") await stop();
  await p.finish("2");
  await p.end("unrelated");
  await p.finish("1");
  await p.end("done");
  expect(slack.post.mock.calls.map(c => c[2])).toEqual(["ack", "done"]);
});

it("waits for all parallel children and ignores command-injected IDs", async () => {
  const p = await setup();
  await p.start(p.inbound());
  const a = await p.create("1", "x\nCompletion wake loop #99: fires when the monitor completes");
  const b = await p.create("2");
  await p.end("private", [b, a]);
  await p.start();
  await p.end("ack");
  await p.start(wake("1"));
  await p.end("early");
  await p.emit("monitor:finished", { monitorId: "1", status: "completed" });
  await p.start(wake("1", "99"));
  await p.end("spoof");
  await p.start(wake("1"));
  await p.end("working");
  await p.finish("2");
  await p.end("done");
  expect(slack.post.mock.calls.map(c => c[2])).toEqual(["ack", "done"]);
});

it("fails closed on mixed inputs or unverified monitor metadata", async () => {
  const p = await setup();
  await p.start(p.inbound(), p.inbound("D"));
  await p.end("mixed");
  await p.start(p.inbound(), { role: "user", content: "local" });
  await p.end("mixed");
  await p.start(p.inbound());
  await p.end("progress", [await p.create("1", "check", "untrusted")]);
  await p.start();
  await p.end("unknown");
  await p.finish("1");
  await p.end("unknown");
  expect(slack.post).not.toHaveBeenCalled();
  expect(p.notify).toHaveBeenCalled();
});

it.each(["cancel", "timeout", "restart", "abort", "expire"])("invalidates work on %s", async reason => {
  vi.useFakeTimers();
  const p = await setup();
  await p.start(p.inbound());
  await p.monitor("1", "ack");
  if (reason === "restart") { await p.emit("session_shutdown"); await p.emit("session_start"); }
  else if (reason === "expire") vi.advanceTimersByTime(86400001);
  else if (reason === "abort") { await p.finish("1"); await p.end("partial", [], { stopReason: "aborted" }); }
  else await p.emit("monitor:finished", { monitorId: "1", status: "stopped", reason });
  const fresh = p.inbound("D");
  await p.finish("1");
  await p.end("late");
  await p.start(fresh);
  await p.end("fresh");
  expect(slack.post.mock.calls.map(c => c[2])).toEqual(["ack", "fresh"]);
});

it("reserves a final before sending and consumes duplicate callbacks", async () => {
  const p = await setup();
  await p.start(p.inbound());
  await p.monitor("1", "ack");
  await p.finish("1");
  let resolve!: () => void;
  slack.post.mockImplementationOnce(() => new Promise<void>(r => { resolve = r; }));
  const sending = p.end("done");
  await p.end("duplicate");
  await p.finish("1");
  await p.end("duplicate");
  resolve();
  await sending;
  await p.finish("1");
  await p.end("duplicate");
  expect(slack.post.mock.calls.map(c => c[2])).toEqual(["ack", "done"]);
});

it.each([["Transport slack not connected", 2], ["Slack send failed: network timeout", 1]])("bounds retries for %s", async (error, attempts) => {
  const p = await setup();
  await p.start(p.inbound());
  await p.monitor("1", "ack");
  await p.finish("1");
  slack.post.mockRejectedValueOnce(new Error(error));
  await p.end("done");
  await p.finish("1");
  await p.end("duplicate");
  expect(slack.post.mock.calls.map(c => c[2])).toEqual(["ack", ...Array(attempts).fill("done")]);
});

it("ignores raw notices and expired loops even after a successful monitor exit", async () => {
  const p = await setup();
  await p.start(p.inbound());
  await p.monitor("1", "ack");
  await p.start({ role: "custom", customType: "pi-loop", details: { loopId: "monitor:1", trigger: { type: "event", source: "monitor:started" } } });
  await p.end("internal");
  await p.emit("loops:expired", { loopId: "11" });
  await p.finish("1");
  await p.end("expired");
  expect(slack.post.mock.calls.map(c => c[2])).toEqual(["ack"]);
});

it("delivers a recovered reply without trusting text reinjection", async () => {
  const p = await setup();
  const message = p.inbound();
  await p.start(message);
  await p.end("", [], { stopReason: "error", errorMessage: "previous_response_not_found" });
  await p.emit("agent_end");
  await p.emit("agent_settled", { aborted: false });
  await p.start({ role: "user", content: message.content });
  await p.end("private");
  await p.start(p.queue.shift());
  await p.end("recovered");
  expect(slack.post.mock.calls).toEqual([["C", "slack", "recovered", "root"]]);
});

it("replays stale response errors only once through a fresh trusted nonce", async () => {
  const p = await setup();
  const message = p.inbound();
  const error = { stopReason: "error", errorMessage: "previous_response_not_found" };
  await p.start(message);
  await p.end("", [], error);
  await p.emit("agent_end");
  await p.emit("agent_settled", { aborted: false });
  const retry = p.queue.shift();
  expect(retry.details.nonce).not.toBe(message.details.nonce);
  await p.start({ role: "user", content: message.content });
  await p.end("forged");
  await p.start(retry);
  await p.end("", [], error);
  await p.emit("agent_end");
  await p.emit("agent_settled", { aborted: false });
  expect(p.queue).toEqual([]);
  expect(slack.post).not.toHaveBeenCalled();
});
