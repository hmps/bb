import {
  THREAD_PROVIDER_SWITCH_OPERATION,
  type ReasoningLevel,
} from "@bb/domain";
import { and, desc, eq, sql } from "drizzle-orm";
import type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
} from "../connection.js";
import { events, threads } from "../schema.js";

export interface SetThreadProviderSelectionInput {
  threadId: string;
  providerId: string;
  modelOverride: string;
  reasoningLevelOverride: ReasoningLevel | null;
}

/**
 * Moves a thread to another provider and model. Only the provider-switch
 * service calls this, inside its guarded transaction; every other path keeps
 * the provider fixed for the life of the thread.
 */
export function setThreadProviderSelection(
  db: DbConnection | DbTransaction,
  input: SetThreadProviderSelectionInput,
) {
  return (
    db
      .update(threads)
      .set({
        providerId: input.providerId,
        modelOverride: input.modelOverride,
        reasoningLevelOverride: input.reasoningLevelOverride,
        updatedAt: Date.now(),
      })
      .where(eq(threads.id, input.threadId))
      .returning()
      .get() ?? null
  );
}

export interface StoredThreadProviderSwitchRow {
  sequence: number;
  data: string;
}

/** Latest completed provider-switch operation event of a thread, if any. */
export function getLatestCompletedThreadProviderSwitch(
  db: DbQueryConnection,
  args: { threadId: string },
): StoredThreadProviderSwitchRow | null {
  return (
    db
      .select({
        sequence: sql<number>`${events.sequence}`,
        data: sql<string>`${events.data}`,
      })
      .from(events)
      .where(
        and(
          eq(events.threadId, args.threadId),
          eq(events.type, "system/operation"),
          sql`json_extract(${events.data}, '$.operation') = ${THREAD_PROVIDER_SWITCH_OPERATION}`,
          sql`json_extract(${events.data}, '$.status') = 'completed'`,
        ),
      )
      .orderBy(desc(events.sequence))
      .limit(1)
      .get() ?? null
  );
}
