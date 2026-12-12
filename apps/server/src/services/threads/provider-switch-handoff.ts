import {
  findStoredEventRow,
  getLatestCompletedThreadContextClearSequence,
  getLatestCompletedThreadProviderSwitch,
} from "@bb/db";
import type { DbQueryConnection } from "@bb/db";
import {
  systemOperationEventDataSchema,
  threadProviderSwitchMetadataSchema,
} from "@bb/domain";
import type { PromptInput, ThreadProviderSwitchMetadata } from "@bb/domain";
import { ApiError } from "../../errors.js";

export interface StoredProviderSwitch {
  sequence: number;
  operationId: string;
  message: string;
  metadata: ThreadProviderSwitchMetadata;
}

/**
 * The thread's latest completed provider switch. The event is written by the
 * switch service only, so a row whose metadata does not parse is a corrupt
 * write; it still bounds the provider session (the SQL boundary does not read
 * metadata) but carries no handoff.
 */
export function readLatestProviderSwitch(
  db: DbQueryConnection,
  threadId: string,
): StoredProviderSwitch | null {
  const row = getLatestCompletedThreadProviderSwitch(db, { threadId });
  if (row === null) {
    return null;
  }
  const data = systemOperationEventDataSchema.safeParse(JSON.parse(row.data));
  if (!data.success) {
    return null;
  }
  const metadata = threadProviderSwitchMetadataSchema.safeParse(
    data.data.metadata,
  );
  if (!metadata.success) {
    return null;
  }
  return {
    sequence: row.sequence,
    operationId: data.data.operationId,
    message: data.data.message,
    metadata: metadata.data,
  };
}

export interface PendingProviderSwitchHandoff {
  input: PromptInput;
  switchSequence: number;
}

/**
 * The switch handoff stays pending until the new provider starts a turn after
 * the switch. A request that fails before `turn/started` leaves it pending, so
 * the next send carries it again; the first started turn consumes it, so it
 * reaches the new provider session exactly once. A context clear after the
 * switch drops it: the summary describes the context the user cleared.
 */
export function resolvePendingProviderSwitchHandoff(
  db: DbQueryConnection,
  threadId: string,
): PendingProviderSwitchHandoff | null {
  const providerSwitch = readLatestProviderSwitch(db, threadId);
  if (
    providerSwitch === null ||
    providerSwitch.metadata.handoff.trim().length === 0 ||
    (getLatestCompletedThreadContextClearSequence(db, { threadId }) ?? 0) >
      providerSwitch.sequence ||
    findStoredEventRow(db, {
      afterSequence: providerSwitch.sequence,
      threadId,
      type: "turn/started",
    }) !== null
  ) {
    return null;
  }
  return {
    input: {
      type: "text",
      text: providerSwitch.metadata.handoff,
      mentions: [],
      visibility: "agent-only",
    },
    switchSequence: providerSwitch.sequence,
  };
}

/**
 * Sequence of the latest completed provider switch, or 0. Provider-scoped
 * state recorded at or before it (session options, provider commands, context
 * usage, model fallback) belongs to the previous provider's session.
 */
export function readProviderSwitchBoundary(
  db: DbQueryConnection,
  args: { threadId: string; atOrBeforeSequence?: number | undefined },
): number {
  return getLatestCompletedThreadProviderSwitch(db, args)?.sequence ?? 0;
}

/**
 * The latest context clear or provider switch. Deferred context requested at
 * or before it belongs to a session the thread no longer continues.
 */
export function readSessionBoundary(
  db: DbQueryConnection,
  threadId: string,
): number {
  return Math.max(
    getLatestCompletedThreadContextClearSequence(db, { threadId }) ?? 0,
    readProviderSwitchBoundary(db, { threadId }),
  );
}

/** Whether `sequence` falls at or before the thread's latest provider switch. */
export function isAtOrBeforeLatestProviderSwitch(
  db: DbQueryConnection,
  args: { threadId: string; sequence: number },
): boolean {
  const providerSwitch = getLatestCompletedThreadProviderSwitch(db, {
    threadId: args.threadId,
  });
  return providerSwitch !== null && args.sequence <= providerSwitch.sequence;
}

/**
 * Rejects actions that would rewind or replay a turn recorded before the
 * thread's latest provider switch. Those turns belong to the previous
 * provider's session and model, which the thread no longer runs.
 */
export function requireAfterLatestProviderSwitch(
  db: DbQueryConnection,
  args: { threadId: string; sequence: number; action: string },
): void {
  if (!isAtOrBeforeLatestProviderSwitch(db, args)) {
    return;
  }
  throw new ApiError(
    409,
    "provider_switched",
    `Cannot ${args.action} across this thread's provider switch: earlier turns ran in another provider session. Send a new message instead.`,
  );
}
