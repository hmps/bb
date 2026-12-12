import {
  THREAD_PROVIDER_SWITCH_OPERATION,
  type ReasoningLevel,
} from "@bb/domain";
import { and, desc, eq, lte, placeholder, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import {
  prepareCachedQueryVariant,
  type DbConnection,
  type DbQueryConnection,
  type DbTransaction,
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

/**
 * Latest completed provider-switch operation event of a thread, if any, at or
 * before `atOrBeforeSequence` when given.
 */
export function getLatestCompletedThreadProviderSwitch(
  db: DbQueryConnection,
  args: { threadId: string; atOrBeforeSequence?: number | undefined },
): StoredThreadProviderSwitchRow | null {
  const bounded = args.atOrBeforeSequence !== undefined;
  return (
    prepareCachedQueryVariant(
      db,
      `threadProviderSwitch.latest:${bounded}`,
      (connection) => {
        const conditions: SQL[] = [
          eq(events.threadId, placeholder("threadId")),
          eq(events.type, "system/operation"),
          sql`json_extract(${events.data}, '$.operation') = ${THREAD_PROVIDER_SWITCH_OPERATION}`,
          sql`json_extract(${events.data}, '$.status') = 'completed'`,
        ];
        if (bounded) {
          conditions.push(
            lte(events.sequence, placeholder("atOrBeforeSequence")),
          );
        }
        return connection
          .select({
            sequence: sql<number>`${events.sequence}`,
            data: sql<string>`${events.data}`,
          })
          .from(events)
          .where(and(...conditions))
          .orderBy(desc(events.sequence))
          .limit(1)
          .prepare();
      },
    ).get({
      atOrBeforeSequence: args.atOrBeforeSequence,
      threadId: args.threadId,
    }) ?? null
  );
}
