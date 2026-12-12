import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  buildHandoff,
  type HandoffMessage,
  type HandoffStats,
} from "./handoff";

type ThreadsArea = BbPluginApi["sdk"]["threads"];

export interface HistoryRow {
  messageSeq: number;
  role: "user" | "assistant";
  text: string;
  initiator?: string;
}

export interface HistoryReader {
  conversationOutline(args: {
    threadId: string;
    signal?: AbortSignal;
  }): Promise<{ items: readonly { messageSeq: number }[] }>;
  message(args: {
    threadId: string;
    seq: number;
    after: number;
    signal?: AbortSignal;
  }): Promise<{ message: HistoryRow; after: readonly HistoryRow[] }>;
}

export interface SwitchSdk {
  threads: HistoryReader &
    Pick<
      ThreadsArea,
      | "get"
      | "defaultExecutionOptions"
      | "checkProviderSwitch"
      | "switchProvider"
    >;
}

export type SwitchCheck = Awaited<
  ReturnType<ThreadsArea["checkProviderSwitch"]>
>;
export type SwitchResult = Awaited<ReturnType<ThreadsArea["switchProvider"]>>;
export type ReasoningLevel = NonNullable<
  Parameters<ThreadsArea["checkProviderSwitch"]>[0]["reasoningLevel"]
>;

export interface SwitchTarget {
  providerId: string;
  model: string;
  reasoningLevel?: ReasoningLevel;
}

const FALLBACK_CONTEXT_TOKENS = 128_000;
const HANDOFF_SHARE_OF_CONTEXT = 0.1;
const CHARS_PER_TOKEN = 3.5;
const MIN_HANDOFF_CHARS = 8_000;
const MAX_HANDOFF_CHARS = 60_000;

const MESSAGE_PAGE_AFTER = 20;

export function destinationContextTokens(target: {
  providerId: string;
  model: string;
}): { tokens: number; known: boolean } {
  const model = target.model.toLowerCase();
  if (model.includes("[1m]")) return { tokens: 1_000_000, known: true };
  if (target.providerId === "claude-code" || model.startsWith("claude")) {
    return { tokens: 200_000, known: true };
  }
  if (target.providerId === "codex" || model.startsWith("gpt-5")) {
    return { tokens: 272_000, known: true };
  }
  return { tokens: FALLBACK_CONTEXT_TOKENS, known: false };
}

export function handoffBudgetChars(
  target: { providerId: string; model: string },
  serverMaxChars: number,
): number {
  const { tokens } = destinationContextTokens(target);
  const chars = Math.floor(tokens * HANDOFF_SHARE_OF_CONTEXT * CHARS_PER_TOKEN);
  return Math.min(
    serverMaxChars,
    Math.max(MIN_HANDOFF_CHARS, Math.min(MAX_HANDOFF_CHARS, chars)),
  );
}

export interface ReadHistoryArgs {
  threadId: string;
  afterSequence: number;
  throughSequence: number;
  signal?: AbortSignal;
  onProgress?(read: number, total: number): void;
}

export async function readHistory(
  sdk: { threads: HistoryReader },
  args: ReadHistoryArgs,
): Promise<HandoffMessage[]> {
  const outline = await sdk.threads.conversationOutline({
    threadId: args.threadId,
    ...(args.signal === undefined ? {} : { signal: args.signal }),
  });
  const wanted = outline.items
    .map((item) => item.messageSeq)
    .filter((seq) => seq > args.afterSequence && seq <= args.throughSequence)
    .sort((left, right) => left - right);
  const bySeq = new Map<number, HandoffMessage>();
  let cursor = 0;
  while (cursor < wanted.length) {
    args.signal?.throwIfAborted();
    const anchor = wanted[cursor];
    if (anchor === undefined) break;
    const page = await sdk.threads.message({
      threadId: args.threadId,
      seq: anchor,
      after: MESSAGE_PAGE_AFTER,
      ...(args.signal === undefined ? {} : { signal: args.signal }),
    });
    for (const row of [page.message, ...page.after]) {
      if (row.messageSeq <= args.afterSequence) continue;
      if (row.messageSeq > args.throughSequence) continue;
      bySeq.set(row.messageSeq, {
        seq: row.messageSeq,
        role: row.role,
        fromUser: row.role === "user" && row.initiator === "user",
        text: row.text,
      });
    }
    const lastSeq = Math.max(
      anchor,
      ...page.after.map((row) => row.messageSeq),
    );

    let next = cursor + 1;
    while (next < wanted.length && (wanted[next] ?? 0) <= lastSeq) next += 1;
    cursor = next;
    args.onProgress?.(Math.min(cursor, wanted.length), wanted.length);
  }
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq);
}

export interface PreparedSwitch {
  check: SwitchCheck;
  handoff: string;
  stats: HandoffStats;
  budgetChars: number;
  contextKnown: boolean;
}

export interface PrepareSwitchArgs {
  threadId: string;
  target: SwitchTarget;
  signal?: AbortSignal;
  onProgress?(read: number, total: number): void;
}

export async function prepareSwitch(
  sdk: SwitchSdk,
  args: PrepareSwitchArgs,
): Promise<PreparedSwitch> {
  const signal = args.signal === undefined ? {} : { signal: args.signal };
  const [check, thread] = await Promise.all([
    sdk.threads.checkProviderSwitch({
      threadId: args.threadId,
      ...args.target,
      ...signal,
    }),
    sdk.threads.get({ threadId: args.threadId, ...signal }),
  ]);
  const budgetChars = handoffBudgetChars(
    check.destination,
    check.handoffMaxChars,
  );
  const messages = await readHistory(sdk, {
    threadId: args.threadId,
    afterSequence: check.contextBoundarySequence,
    throughSequence: check.snapshotSequence,
    ...signal,
    ...(args.onProgress === undefined ? {} : { onProgress: args.onProgress }),
  });
  const built = buildHandoff({
    threadId: args.threadId,
    threadTitle: thread.title ?? thread.titleFallback ?? null,
    messages,
    budgetChars,
  });
  return {
    check,
    handoff: built.text,
    stats: built.stats,
    budgetChars,
    contextKnown: destinationContextTokens(check.destination).known,
  };
}

export function newSwitchRequestId(): string {
  return `thread-switch-${globalThis.crypto.randomUUID()}`;
}

export function describeExecution(providerId: string, model: string | null) {
  return model === null ? providerId : `${providerId} · ${model}`;
}
