import { createConnection } from "node:net";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExternalMessage } from "./types.js";

export const MAX_COMPACT_INSTRUCTIONS = 500;
export const COMPACT_ACKNOWLEDGEMENT =
  "Compaction requested. I’ll compact this session, then the gateway will restart and reconnect.";
export const COMPACT_BUSY_ACKNOWLEDGEMENT =
  "Session compaction is already in progress. Please retry after the gateway reconnects.";
export const COMPACT_INVALID_ACKNOWLEDGEMENT =
  `Compaction instructions must be ${MAX_COMPACT_INSTRUCTIONS} characters or fewer and contain no control characters.`;

const NATURAL_COMMAND_RE = /^(?:compact session|compact current session|compact the current session)$/i;
const SLASH_COMMAND_RE = /^\/compact(?: ([\s\S]*))?$/i;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const COMPACT_SIGNAL = Buffer.from([0x43]);

export type CompactRequestParseResult =
  | { kind: "none" }
  | { kind: "request"; customInstructions?: string }
  | { kind: "reject"; reason: "control-characters" | "instructions-too-long" };

export function parseCompactRequest(text: string): CompactRequestParseResult {
  const body = text.replace(/^ +| +$/g, "");
  if (NATURAL_COMMAND_RE.test(body)) return { kind: "request" };

  const slash = SLASH_COMMAND_RE.exec(body);
  if (!slash) return { kind: "none" };

  // Validate the exact, untrimmed capture. Trimming first would let leading or
  // trailing tabs/newlines/control bytes disappear before validation.
  const rawInstructions = slash[1];
  if (rawInstructions === undefined || /^ *$/.test(rawInstructions)) {
    return { kind: "request" };
  }
  if (CONTROL_RE.test(rawInstructions)) {
    return { kind: "reject", reason: "control-characters" };
  }
  if (Array.from(rawInstructions).length > MAX_COMPACT_INSTRUCTIONS) {
    return { kind: "reject", reason: "instructions-too-long" };
  }

  const customInstructions = rawInstructions.replace(/^ +| +$/g, "");
  return customInstructions ? { kind: "request", customInstructions } : { kind: "request" };
}

export type CompactContext = Pick<ExtensionContext, "compact" | "isIdle">;

type CompactControlDependencies = {
  sendMessage: (message: ExternalMessage, text: string) => Promise<void>;
  disconnectTransport: (transport: string) => Promise<void>;
  notifySupervisor: () => void | Promise<void>;
  waitBeforeDisconnectRetry?: (attempt: number) => Promise<void>;
  onError?: (message: string, error?: unknown) => void;
};

type ActiveRequest = {
  id: number;
  generation: number;
  message: ExternalMessage;
  customInstructions?: string;
};

type Phase = "idle" | "acknowledging" | "acknowledged" | "compacting" | "disconnecting";

/**
 * Opt-in, authenticated remote compaction controller.
 *
 * Call handleAuthorizedMessage only after transport authorization succeeds.
 * The controller posts the acknowledgement directly to that exact message's
 * chat/thread, waits for an already-active agent run to settle, and never binds
 * compaction to an unrelated turn_end event.
 */
export class RemoteCompactController {
  private generation = 0;
  private nextRequestId = 0;
  private phase: Phase = "idle";
  private context: CompactContext | undefined;
  private active: ActiveRequest | undefined;

  constructor(private readonly dependencies: CompactControlDependencies) {}

  startSession(context: CompactContext): void {
    this.generation += 1;
    this.context = context;
    this.phase = "idle";
    this.active = undefined;
  }

  shutdownSession(): void {
    this.generation += 1;
    this.context = undefined;
    this.phase = "idle";
    this.active = undefined;
  }

  async handleAuthorizedMessage(message: ExternalMessage): Promise<boolean> {
    if (message.transport !== "slack") return false;

    if (this.phase !== "idle") {
      await this.dependencies.sendMessage(message, COMPACT_BUSY_ACKNOWLEDGEMENT);
      return true;
    }

    const parsed = parseCompactRequest(message.content);
    if (parsed.kind === "none") return false;
    if (parsed.kind === "reject") {
      await this.dependencies.sendMessage(message, COMPACT_INVALID_ACKNOWLEDGEMENT);
      return true;
    }

    const context = this.context;
    if (!context) return false;

    const request: ActiveRequest = {
      id: ++this.nextRequestId,
      generation: this.generation,
      message,
      customInstructions: parsed.customInstructions,
    };
    this.active = request;
    this.phase = "acknowledging";

    try {
      // Delivery success is the commit point. A failed Slack post must not
      // compact, disconnect, or signal the supervisor.
      await this.dependencies.sendMessage(message, COMPACT_ACKNOWLEDGEMENT);
    } catch (error) {
      if (this.isCurrent(request)) {
        this.phase = "idle";
        this.active = undefined;
      }
      this.dependencies.onError?.("Failed to acknowledge remote compaction", error);
      return true;
    }

    if (!this.isCurrent(request)) return true;
    this.phase = "acknowledged";
    this.startCompactionWhenIdle(request, context);
    return true;
  }

  agentSettled(context: CompactContext): void {
    const request = this.active;
    if (!request || this.phase !== "acknowledged") return;

    // Pi may supply a fresh ExtensionContext wrapper for each event. Session and
    // request generations establish ownership; the current event context is the
    // only safe object on which to check idleness and invoke compact().
    this.startCompactionWhenIdle(request, context);
  }

  private isCurrent(request: ActiveRequest): boolean {
    return (
      this.active?.id === request.id &&
      this.active.generation === request.generation &&
      request.generation === this.generation
    );
  }

  private startCompactionWhenIdle(request: ActiveRequest, context: CompactContext): void {
    if (!this.isCurrent(request) || this.phase !== "acknowledged" || !context.isIdle()) return;

    this.phase = "compacting";
    try {
      context.compact({
        customInstructions: request.customInstructions,
        onComplete: () => {
          void this.complete(request);
        },
        onError: (error) => {
          if (!this.isCurrent(request)) return;
          this.phase = "idle";
          this.active = undefined;
          this.dependencies.onError?.("Remote compaction failed", error);
        },
      });
    } catch (error) {
      if (!this.isCurrent(request)) return;
      this.phase = "idle";
      this.active = undefined;
      this.dependencies.onError?.("Remote compaction could not start", error);
    }
  }

  private async complete(request: ActiveRequest): Promise<void> {
    if (!this.isCurrent(request) || this.phase !== "compacting") return;

    // Close the logical intake gate synchronously, then stop the physical Slack
    // transport before notifying the supervisor. Late inbound callbacks see the
    // non-idle phase and cannot enter Pi's replaced session context.
    this.phase = "disconnecting";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await this.dependencies.disconnectTransport(request.message.transport);
      } catch (error) {
        this.dependencies.onError?.(
          `Failed to disconnect transport after compaction (attempt ${attempt}/3)`,
          error,
        );
        if (!this.isCurrent(request) || this.phase !== "disconnecting" || attempt === 3) return;
        if (this.dependencies.waitBeforeDisconnectRetry) {
          await this.dependencies.waitBeforeDisconnectRetry(attempt);
        } else {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if (!this.isCurrent(request) || this.phase !== "disconnecting") return;
        continue;
      }

      if (!this.isCurrent(request) || this.phase !== "disconnecting") return;
      try {
        await this.dependencies.notifySupervisor();
      } catch (error) {
        this.dependencies.onError?.("Failed to notify supervisor after compaction", error);
      }
      return;
    }
  }
}

/**
 * Build the harness notification client for a private Unix-domain socket.
 *
 * The path is only rendezvous metadata, not a credential. The supervising
 * listener must authorize this exact Pi process with Linux peer credentials
 * (SO_PEERCRED); a tool child that learns the path still has a different PID.
 */
export function createCompactSocketNotifier(
  value = process.env.PI_MSG_BRIDGE_COMPACT_SOCKET,
): (() => Promise<void>) | undefined {
  if (!value?.startsWith("/") || value.includes("\0")) return undefined;

  let used = false;
  return async () => {
    if (used) return;
    used = true;

    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ path: value });
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (error) reject(error);
        else resolve();
      };

      socket.once("error", finish);
      socket.once("connect", () => {
        socket.write(COMPACT_SIGNAL);
      });
      socket.once("data", (reply) => {
        if (Buffer.from(reply).equals(Buffer.from("A"))) finish();
        else finish(new Error("Supervisor rejected compact notification"));
      });
      socket.once("close", () => {
        finish(new Error("Supervisor closed compact notification without acknowledgement"));
      });
    });
  };
}
