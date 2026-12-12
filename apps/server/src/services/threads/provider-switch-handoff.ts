import {
  findStoredEventRow,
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
 * reaches the new provider session exactly once.
 */
export function resolvePendingProviderSwitchHandoff(
  db: DbQueryConnection,
  threadId: string,
): PendingProviderSwitchHandoff | null {
  const providerSwitch = readLatestProviderSwitch(db, threadId);
  if (
    providerSwitch === null ||
    providerSwitch.metadata.handoff.trim().length === 0 ||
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
