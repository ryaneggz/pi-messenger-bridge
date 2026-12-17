import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.js";
import { extractTextFromMessage, formatToolCalls, hasToolCalls, splitMessage } from "./formatting.js";
import type { TransportManager } from "./transports/manager.js";
import type { ExternalMessage, PendingRemoteChat } from "./types.js";

type Request = {
  destination: PendingRemoteChat;
  timer: NodeJS.Timeout;
  retried: boolean;
};

type Prompt = { request: Request; initial: boolean; content?: string };
type Monitor = { request: Request; started: number; command: string; loopId?: string; finished: boolean };
type Wake = { nonce?: string; loopId?: string; timestamp?: number; recurring?: boolean;
  trigger?: { type?: string; source?: string; filter?: string } };

function completion(event: ToolResultEvent) {
  const details = event.details as { kind?: string; action?: string; tone?: string; summary?: string } | undefined;
  const block = event.content[0];
  const command = event.input.command;
  if (event.isError || details?.kind !== "monitor" || details.action !== "create" || details.tone !== "success" ||
      typeof details.summary !== "string" || typeof command !== "string" || event.content.length !== 1 || block?.type !== "text") return;
  const id = /^Monitor #(\d+) running · /.exec(details.summary)?.[1];
  if (!id) return;
  const prefix = `Monitor #${id} started: ${command.slice(0, 60)}\n` +
    `Progress: MonitorList shows the live output tail; monitor:output is rate-limited (monitorId: ${id})\n`;
  if (!block.text.startsWith(prefix)) return;
  const loopId = /^Inactivity timeout: (?:none|[\d.e+-]+s)\nCompletion wake loop #(\d+): fires when the monitor completes — no polling needed$/.exec(block.text.slice(prefix.length))?.[1];
  if (loopId) return { id, loopId, command };
}

function rejected(error: unknown, transport: string) {
  if (!(error instanceof Error)) return false;
  return error.message === `Transport ${transport} not connected` || error.message === `Transport ${transport} not found` ||
    (transport === "slack" && (error.message === "Slack not connected" ||
      /^Slack send failed: An API error occurred: (?:channel_not_found|not_in_channel|invalid_auth|missing_scope|is_archived)$/.test(error.message)));
}

export function registerDelivery(pi: ExtensionAPI, manager: TransportManager, warn: (message: string) => void) {
  const requests = new Set<Request>();
  const queued = new Map<string, Prompt>();
  const monitors = new Map<string, Monitor>();
  let starts = new Map<string, Monitor>();
  const results = new Map<string, ReturnType<typeof completion>>();
  let active: Prompt | undefined;
  let retry: Prompt | undefined;
  let received = false;
  let turnOpen = false;

  function close(request: Request) {
    clearTimeout(request.timer);
    requests.delete(request);
    for (const [nonce, prompt] of queued) if (prompt.request === request) queued.delete(nonce);
    for (const [id, monitor] of monitors) if (monitor.request === request) monitors.delete(id);
    if (active?.request === request) active = undefined;
    if (retry?.request === request) retry = undefined;
  }

  function reset() {
    for (const request of requests) close(request);
    results.clear();
    starts.clear();
    received = false;
    turnOpen = false;
  }

  function submit(prompt: Prompt) {
    const nonce = randomUUID();
    queued.set(nonce, prompt);
    try {
      pi.sendMessage({ customType: "msg-bridge", content: prompt.content!, display: true, details: { nonce } },
        { deliverAs: "followUp", triggerTurn: true });
    } catch {
      close(prompt.request);
      warn("Could not queue remote request");
    }
  }

  function inbound(msg: ExternalMessage) {
    const { chatId, transport, username, messageId } = msg;
    const threadId = transport === "slack" && msg.isGroupChat === false ? undefined : msg.threadId;
    const request: Request = { destination: { chatId, transport, username, messageId, threadId }, retried: false,
      timer: setTimeout(() => close(request), 86400000).unref() };
    requests.add(request);
    submit({ request, initial: true, content: `[📱 @${username} via ${transport}]: ${msg.content}` });
  }

  pi.events.on("monitor:started", data => {
    if (!turnOpen || !active) return;
    const event = data as { monitorId: string; command: string; timestamp: number };
    if (!event || typeof event.monitorId !== "string" || !Number.isFinite(event.timestamp)) return;
    const existing = monitors.get(event.monitorId) ?? starts.get(event.monitorId);
    if (existing) {
      close(existing.request);
      if (active) close(active.request);
      warn("Conflicting monitor ownership");
      return;
    }
    starts.set(event.monitorId, { request: active.request, command: event.command, started: event.timestamp, finished: false });
  });

  pi.events.on("monitor:finished", data => {
    const event = data as { monitorId: string; status: string };
    const monitor = monitors.get(event?.monitorId) ?? starts.get(event?.monitorId);
    if (!monitor) return;
    if (event.status === "completed" || event.status === "error") monitor.finished = true;
    else if (monitor.loopId) close(monitor.request);
    else starts.delete(event.monitorId);
  });

  pi.events.on("loops:expired", data => {
    const loopId = (data as Wake)?.loopId;
    if (loopId) for (const monitor of monitors.values()) if (monitor.loopId === loopId) close(monitor.request);
  });

  function claim(customType: string, details: Wake | undefined): Prompt | undefined {
    if (customType === "msg-bridge" && details?.nonce) {
      const prompt = queued.get(details.nonce);
      queued.delete(details.nonce);
      return prompt;
    }
    const trigger = details?.trigger;
    if (customType !== "pi-loop" || details?.recurring !== false || !details.loopId ||
        trigger?.type !== "event" || trigger.source !== "monitor:done" || typeof trigger.filter !== "string") return;
    const id = /^\{"monitorId":"(\d+)"\}$/.exec(trigger.filter)?.[1];
    if (!id) return;
    const monitor = monitors.get(id);
    if (!monitor?.finished || monitor.loopId !== details.loopId || typeof details.timestamp !== "number" ||
        !(details.timestamp >= monitor.started)) return;
    monitors.delete(id);
    return { request: monitor.request, initial: false };
  }

  pi.on("turn_start", () => {
    turnOpen = true;
    received = false;
    results.clear();
  });

  pi.on("message_start", async ({ message }) => {
    if (!turnOpen || (message.role !== "user" && message.role !== "custom")) return;
    const prompt = message.role === "custom" ? claim(message.customType, message.details as Wake) : undefined;
    if (received || active) {
      if (active) close(active.request);
      if (prompt) close(prompt.request);
      warn("Mixed prompts: remote delivery disabled");
    } else if (prompt) {
      active = prompt;
      const { chatId, transport } = prompt.request.destination;
      await manager.sendTyping(chatId, transport).catch(() => {});
    } else if (message.role === "custom" && (message.customType === "msg-bridge" || message.customType === "pi-loop")) {
      warn("No verified remote owner for this prompt");
    }
    received = true;
  });

  pi.on("tool_result", event => {
    if (active && event.toolName === "MonitorCreate" && event.input.onDone) {
      results.set(event.toolCallId, results.has(event.toolCallId) ? undefined : completion(event));
    }
  });

  async function send(request: Request, text: string) {
    const { chatId, transport, threadId } = request.destination;
    for (const chunk of splitMessage(text, 4000)) {
      for (let attempt = 0; attempt < 2 && requests.has(request); attempt++) {
        try {
          await manager.sendMessage(chatId, transport, chunk, threadId);
          break;
        } catch (error) {
          const definite = rejected(error, transport);
          if (definite && !attempt) continue;
          warn(`${transport} delivery ${definite ? "rejected twice" : "uncertain; not resending"}`);
          return;
        }
      }
    }
  }

  pi.on("turn_end", async ({ message }) => {
    if (!turnOpen) return;
    turnOpen = false;
    const candidates = starts;
    starts = new Map();
    if (!active) return;
    const prompt = active;
    active = undefined;
    const { request } = prompt;
    if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") {
      if (message.role === "assistant" && message.stopReason === "error" && prompt.content && !request.retried &&
          /\bprevious_response_not_found\b/.test(message.errorMessage ?? "")) {
        request.retried = true;
        retry = prompt;
      } else close(request);
      return;
    }
    const text = extractTextFromMessage(message).trim();
    if (hasToolCalls(message)) {
      for (const call of message.content) {
        if (call.type !== "toolCall" || call.name !== "MonitorCreate" || !call.arguments.onDone) continue;
        const result = results.get(call.id);
        const monitor = result && candidates.get(result.id);
        if (!result || !monitor || monitor.request !== request || monitor.loopId || monitor.command !== result.command) {
          close(request);
          warn("Cannot verify monitor completion route");
          return;
        }
        monitor.loopId = result.loopId;
        monitors.set(result.id, monitor);
      }
      prompt.content = undefined;
      active = prompt;
      if (request.destination.transport !== "slack") {
        const body = [text, !loadConfig().hideToolCalls && formatToolCalls(message)].filter(Boolean).join("\n\n");
        if (body) await send(request, body);
      }
      return;
    }
    if (message.stopReason !== "stop") {
      close(request);
      return;
    }
    const pending = [...monitors.values()].some(m => m.request === request && m.loopId);
    if (text && (prompt.initial || !pending)) await send(request, text);
    if (!pending) close(request);
  });

  pi.on("agent_end", () => {
    starts.clear();
    if (active) close(active.request);
  });
  const runtime = pi as ExtensionAPI & {
    on(name: "agent_settled", handler: (event: { aborted: boolean }) => void): void;
  };
  runtime.on("agent_settled", ({ aborted }) => {
    if (!retry) return;
    const prompt = retry;
    retry = undefined;
    if (aborted) close(prompt.request);
    else submit(prompt);
  });
  return { inbound, reset };
}
