import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type {
  HistoryRow,
  SwitchCheck,
  SwitchResult,
  SwitchSdk,
} from "./prepare";

export interface FakeSwitchState {
  rows: HistoryRow[];
  check: SwitchCheck;
  messageCalls: number[];
  switchCalls: Parameters<
    SwitchSdk["threads"]["experimental_switchProvider"]
  >[0][];
  switchError: Error | null;
  switchAlreadyApplied: boolean;
}

export const FALLBACK_TITLE_WITH_SECRET =
  "Deploy with key sk-proj-abcdefghijklmnopqrstuvwx1234";

export function makeCheck(overrides: Partial<SwitchCheck> = {}): SwitchCheck {
  return {
    snapshotSequence: 100,
    contextBoundarySequence: 0,
    source: { providerId: "codex", model: "gpt-5", available: true },
    destination: {
      providerId: "claude-code",
      model: "claude-opus-4-8",
      reasoningLevel: null,
      permissionMode: null,
    },
    blockers: [],
    handoffMaxChars: 124_000,
    ...overrides,
  };
}

export function evenRows(count: number): HistoryRow[] {
  return Array.from({ length: count }, (_, index) => {
    const seq = (index + 1) * 2;
    return index % 2 === 0
      ? { messageSeq: seq, role: "user", initiator: "user", text: `ask ${seq}` }
      : { messageSeq: seq, role: "assistant", text: `answer ${seq}` };
  });
}

export function createFakeSwitchSdk(rows: HistoryRow[]): {
  sdk: SwitchSdk;
  state: FakeSwitchState;
} {
  const state: FakeSwitchState = {
    rows,
    check: makeCheck(),
    messageCalls: [],
    switchCalls: [],
    switchError: null,
    switchAlreadyApplied: false,
  };
  const sdk: SwitchSdk = {
    threads: {
      async get(args) {
        return makeThreadResponse({
          id: args.threadId,
          title: null,
          titleFallback: FALLBACK_TITLE_WITH_SECRET,
        });
      },
      async defaultExecutionOptions() {
        return null;
      },
      async experimental_checkProviderSwitch() {
        return state.check;
      },
      async conversationOutline() {
        return {
          items: state.rows.map((row) => ({ messageSeq: row.messageSeq })),
        };
      },
      async message(args) {
        state.messageCalls.push(args.seq);
        const index = state.rows.findIndex(
          (row) => row.messageSeq === args.seq,
        );
        const message = state.rows[index];
        if (message === undefined) throw new Error(`no message ${args.seq}`);
        return {
          message,
          after: state.rows.slice(index + 1, index + 1 + args.after),
        };
      },
      async experimental_switchProvider(args): Promise<SwitchResult> {
        state.switchCalls.push(args);
        if (state.switchError !== null) throw state.switchError;
        return {
          operationId: "op_1",
          switchSequence: 101,
          fromProviderId: "codex",
          fromModel: "gpt-5",
          toProviderId: args.providerId,
          toModel: args.model,
          reasoningLevel: args.reasoningLevel ?? null,
          alreadyApplied: state.switchAlreadyApplied,
        };
      },
    },
  };
  return { sdk, state };
}

type ThreadsArea = BbPluginApi["sdk"]["threads"];
type ConversationRow = Awaited<ReturnType<ThreadsArea["message"]>>["message"];
type OutlineItem = Awaited<
  ReturnType<ThreadsArea["conversationOutline"]>
>["items"][number];

export function wireRow(row: HistoryRow): ConversationRow {
  const base = {
    id: `row-${row.messageSeq}`,
    threadId: "thr_1",
    turnId: null,
    sourceSeqStart: row.messageSeq,
    sourceSeqEnd: row.messageSeq,
    startedAt: row.messageSeq,
    createdAt: row.messageSeq,
    kind: "conversation" as const,
    messageSeq: row.messageSeq,
    text: row.text,
    attachments: null,
  };
  return row.role === "assistant"
    ? { ...base, role: "assistant", turnRequest: null }
    : {
        ...base,
        role: "user",
        initiator: "user",
        senderThreadId: null,
        systemMessageKind: "unlabeled",
        systemMessageSubject: null,
        turnRequest: { isGrouped: false, kind: "message", status: "accepted" },
        mentions: [],
      };
}

export function wireOutlineItem(row: HistoryRow): OutlineItem {
  return {
    id: `row-${row.messageSeq}`,
    messageSeq: row.messageSeq,
    role: row.role,
    preview: row.text,
    attachmentSummary: null,
  };
}
