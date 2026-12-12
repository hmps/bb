import {
  findStoredEventRow,
  getLastStoredTurnRequestEvent,
  getThread,
} from "@bb/db";
import type { DbQueryConnection } from "@bb/db";
import type { PromptInput } from "@bb/domain";
import { ApiError } from "../../errors.js";
import {
  readSessionBoundary,
  resolvePendingProviderSwitchHandoff,
} from "./provider-switch-handoff.js";
import { parseStoredTurnRequestEvent } from "./thread-events.js";

export interface DeferredFirstTurnContext {
  input: PromptInput[];
  requestSequence: number;
}

export interface PromptWithGroups {
  input: PromptInput[];
  inputGroups?: PromptInput[][];
}

export interface GroupedPrompt {
  input: PromptInput[];
  inputGroups: PromptInput[][];
}

export function getLeadingAgentOnlyInput(input: PromptInput[]): PromptInput[] {
  const visibleInputIndex = input.findIndex(
    (item) => item.visibility !== "agent-only",
  );
  return input.slice(
    0,
    visibleInputIndex === -1 ? input.length : visibleInputIndex,
  );
}

/**
 * Agent-only context that the next turn must carry: a spawn seed or an
 * undelivered retry, and the handoff of a provider switch that no turn has
 * started on yet. A request sent after the switch already carries the handoff
 * in its stored input, so it is added only when it is missing.
 */
export function resolveDeferredFirstTurnContext(
  db: DbQueryConnection,
  threadId: string,
): DeferredFirstTurnContext | null {
  const requested = resolveRequestedFirstTurnContext(db, threadId);
  const handoff = resolvePendingProviderSwitchHandoff(db, threadId);
  if (handoff === null) {
    return requested;
  }
  const requestSequence = Math.max(
    handoff.switchSequence,
    requested?.requestSequence ??
      getLastStoredTurnRequestEvent(db, threadId)?.sequence ??
      0,
  );
  const carried =
    requested?.input.some(
      (item) =>
        item.type === "text" &&
        handoff.input.type === "text" &&
        item.text === handoff.input.text,
    ) ?? false;
  return {
    input: carried
      ? (requested?.input ?? [])
      : [handoff.input, ...(requested?.input ?? [])],
    requestSequence,
  };
}

function resolveRequestedFirstTurnContext(
  db: DbQueryConnection,
  threadId: string,
): DeferredFirstTurnContext | null {
  const row = getLastStoredTurnRequestEvent(db, threadId);
  if (!row || row.type !== "client/turn/requested") {
    return null;
  }
  // A context clear or provider switch after the request ends the session it
  // was meant for, so its undelivered context does not carry over.
  if (row.sequence <= readSessionBoundary(db, threadId)) {
    return null;
  }
  const request = parseStoredTurnRequestEvent(row);
  const isSeedRequest =
    request.source === "spawn" &&
    request.request.method === "thread/start" &&
    request.initiator === "agent" &&
    request.senderThreadId !== null &&
    request.target.kind === "thread-start";
  const isUndeliveredRetry =
    request.source === "tell" &&
    request.request.method === "turn/start" &&
    request.target.kind === "new-turn" &&
    getThread(db, threadId)?.status === "error";
  const leadingInput = getLeadingAgentOnlyInput(request.input);
  const context = leadingInput.length > 0 ? [...leadingInput] : null;
  if (
    context === null ||
    (!isSeedRequest && !isUndeliveredRetry) ||
    findStoredEventRow(db, {
      afterSequence: row.sequence,
      threadId,
      type: "turn/started",
    }) !== null
  ) {
    return null;
  }
  return { input: context, requestSequence: row.sequence };
}

export function prependDeferredFirstTurnContext(
  prompt: GroupedPrompt,
  context: DeferredFirstTurnContext | null,
): GroupedPrompt;
export function prependDeferredFirstTurnContext(
  prompt: PromptWithGroups,
  context: DeferredFirstTurnContext | null,
): PromptWithGroups;
export function prependDeferredFirstTurnContext(
  prompt: PromptWithGroups,
  context: DeferredFirstTurnContext | null,
): PromptWithGroups {
  if (!context) {
    return prompt;
  }
  return {
    input: [...context.input, ...prompt.input],
    ...(prompt.inputGroups !== undefined
      ? {
          inputGroups: [
            [...context.input, ...prompt.inputGroups[0]!],
            ...prompt.inputGroups.slice(1),
          ],
        }
      : {}),
  };
}

export function requireDeferredFirstTurnContextCurrent(
  db: DbQueryConnection,
  args: { requestSequence: number; threadId: string },
): void {
  const current = resolveDeferredFirstTurnContext(db, args.threadId);
  if (current?.requestSequence === args.requestSequence) {
    return;
  }
  throw new ApiError(
    409,
    "invalid_request",
    "Thread already accepted its first real turn",
  );
}
