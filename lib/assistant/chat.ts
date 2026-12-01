import { AbortedError, type MessagesClient, describeApiError, runToolLoop } from "../llm/loop";
import type { MessageParam } from "../llm/types";
import { addAudit, getSettings } from "../database/repo";
import type { Ctx } from "../server/context";
import { createExecutor } from "./executor";
import { type Part, addMessage, createConversation, getConversation, getMessages, replayHistory } from "./history";
import { pseudonymisingClient } from "../privacy/client";
import { auditPrivacy, pseudonymiserFor } from "../privacy/session";
import { providerFor } from "../providers/registry";
import { NEUTRAL_TOOLS, createNeutralExecutor } from "./neutral";
import { PROPOSE_TOOL } from "./propose";
import { buildToolSet } from "./policy";
import { buildSystem } from "./system";
import type { McpService } from "../mcp/service";
import { CLOUD_SYSTEM, CLOUD_TOOLS, CloudMask, cloudMaskingClient, createCloudExecutor } from "../cloud/assistant";
import { latestScan } from "../cloud/changes";

async function isProduction(scopeId: string): Promise<boolean> {
  try {
    return (await providerFor(scopeId).provider?.getTopology(scopeId))?.lab.environment === "production";
  } catch {
    return true; // when unsure, behave as if it is production
  }
}

export type ChatEvent =
  | { type: "conversation"; id: string; title: string }
  | { type: "text"; delta: string }
  | { type: "tool_start"; id: string; tool: string; input: unknown }
  | { type: "tool_result"; id: string; ok: boolean; output: string; ms: number | null }
  | { type: "done"; toolCalls: number; stopReason: string | null }
  | { type: "error"; message: string };

const DISPLAY_OUTPUT_CHARS = 6000;
const active = new Set<string>();

export class ChatBusyError extends Error {}
export class UnknownConversationError extends Error {}

/**
 * One assistant turn: store the question, let Claude read the lab through the allowed tools, stream what
 * happens, and store the result. A failed or stopped turn is still stored, so the transcript stays honest.
 */
export async function runChat(
  ctx: Ctx & { llm: NonNullable<Ctx["llm"]>; mcp: McpService | null },
  input: { conversationId?: string; cloudAccount?: string; message: string; signal?: AbortSignal; emit: (e: ChatEvent) => void },
): Promise<void> {
  const { db, mcp } = ctx;
  const settings = getSettings(db);
  const model = ctx.claude.model;
  if (!model) throw new Error("No AI model is configured.");

  let conv = input.conversationId ? getConversation(db, input.conversationId) : null;
  if (input.conversationId && !conv) throw new UnknownConversationError();
  // What the conversation is about: a cloud account, or the selected lab or network. One is never continued as the other.
  const account = input.cloudAccount ?? null;
  const about = account ? `aws:${account}` : settings.selectedLabId;
  if (conv && (account || conv.labId?.startsWith("aws:")) && conv.labId !== about) throw new UnknownConversationError();
  if (conv && active.has(conv.id)) throw new ChatBusyError();
  conv ??= createConversation(db, about, input.message);
  active.add(conv.id);

  try {
    const history = replayHistory(getMessages(db, conv.id));
    addMessage(db, conv.id, "user", [{ type: "text", text: input.message }]);
    addAudit(db, { kind: "request", actor: "user", summary: `Asked the assistant: ${input.message.replace(/\s+/g, " ").slice(0, 120)}`, data: { conversationId: conv.id, labId: about } });
    input.emit({ type: "conversation", id: conv.id, title: conv.title });

    const messages: MessageParam[] = [...history];
    const last = messages.at(-1);
    if (last?.role === "user") last.content = `${last.content as string}\n\n${input.message}`;
    else messages.push({ role: "user", content: input.message });

    // CML networks use the MCP server's own read tools; every other network goes through its provider and transport.
    const scoped = !account && settings.selectedLabId ? providerFor(settings.selectedLabId).provider : null;
    const neutral = scoped && scoped.kind !== "cml" ? scoped : null;
    if (!account && !neutral && !mcp) throw new Error("The MCP connection is not available.");
    const cmlToolSet = account || neutral ? null : buildToolSet(mcp!.tools());
    const tools = account ? CLOUD_TOOLS : neutral ? NEUTRAL_TOOLS : [...cmlToolSet!.tools, ...(settings.selectedLabId ? [PROPOSE_TOOL] : [])];
    const parts: Part[] = [];
    const toolPart = (id: string) => parts.find((p): p is Extract<Part, { type: "tool" }> => p.type === "tool" && p.id === id);
    const execute = account ? createCloudExecutor(db, account) : neutral ? createNeutralExecutor({ db, provider: neutral, scopeId: settings.selectedLabId! }) : createExecutor({ db, mcp: mcp!, toolSet: cmlToolSet!, scopeId: settings.selectedLabId });

    let error: string | null = null;
    let toolCalls = 0;
    let stopReason: string | null = null;
    // Everything that crosses to Claude goes through one wrapper that swaps identifying data for stand-ins and back.
    const pseudo = account ? null : await pseudonymiserFor(db, settings.selectedLabId, [settings.selectedLabTitle]);
    const rawClient: MessagesClient = ctx.llm;
    try {
      const result = await runToolLoop({
        // A cloud account is always masked, whatever the privacy setting says about labs and networks.
        client: account ? cloudMaskingClient(rawClient, new CloudMask(latestScan(db, account).snapshot)) : pseudo ? pseudonymisingClient(rawClient, pseudo) : rawClient,
        model,
        system: account ? CLOUD_SYSTEM : buildSystem(settings.selectedLabId ? { id: settings.selectedLabId, title: settings.selectedLabTitle ?? settings.selectedLabId } : null, settings.executionMode, neutral ? { production: scoped ? await isProduction(settings.selectedLabId!) : false, direct: true } : undefined),
        messages,
        tools,
        execute,
        maxToolCalls: 12,
        signal: input.signal,
        onText: (delta) => {
          const tail = parts.at(-1);
          if (tail?.type === "text") tail.text += delta;
          else parts.push({ type: "text", text: delta });
          input.emit({ type: "text", delta });
        },
        onToolUse: (id, tool, args) => {
          parts.push({ type: "tool", id, tool, input: args, ok: null, output: "", ms: null });
          input.emit({ type: "tool_start", id, tool, input: args });
        },
        onToolResult: (id, _tool, r) => {
          const output = r.content.length > DISPLAY_OUTPUT_CHARS ? `${r.content.slice(0, DISPLAY_OUTPUT_CHARS)}\n[shown truncated]` : r.content;
          const p = toolPart(id);
          if (p) Object.assign(p, { ok: !r.isError, output, ms: r.durationMs ?? null });
          input.emit({ type: "tool_result", id, ok: !r.isError, output, ms: r.durationMs ?? null });
        },
      });
      toolCalls = result.toolCalls;
      stopReason = result.stopReason;
      // Without streaming nothing was emitted as text; make sure the answer is in the transcript either way.
      if (!parts.some((p) => p.type === "text" && p.text.trim()) && result.text.trim()) {
        parts.push({ type: "text", text: result.text });
        input.emit({ type: "text", delta: result.text });
      }
    } catch (e) {
      error = e instanceof AbortedError ? "Stopped before it finished." : describeApiError(e);
      if (!(e instanceof AbortedError)) addAudit(db, { kind: "error", actor: "system", summary: `Assistant turn failed: ${error}`, data: { conversationId: conv.id } });
    }

    auditPrivacy(db, "Assistant turn", pseudo, settings.selectedLabId);
    addMessage(db, conv.id, "assistant", parts, error);
    if (error) input.emit({ type: "error", message: error });
    else input.emit({ type: "done", toolCalls, stopReason });
  } finally {
    active.delete(conv.id);
  }
}
