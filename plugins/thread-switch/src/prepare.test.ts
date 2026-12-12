import { describe, expect, it } from "vitest";
import {
  createFakeSwitchSdk,
  evenRows,
  FALLBACK_TITLE_WITH_SECRET,
  makeCheck,
} from "./fake-sdk.test-support";
import {
  destinationContextTokens,
  handoffBudgetChars,
  prepareSwitch,
  readHistory,
} from "./prepare";

describe("destination budget", () => {
  it("knows bb's built-in providers and falls back conservatively", () => {
    expect(
      destinationContextTokens({
        providerId: "claude-code",
        model: "claude-opus-4-8",
      }),
    ).toEqual({ tokens: 200_000, known: true });
    expect(
      destinationContextTokens({
        providerId: "claude-code",
        model: "claude-opus-4-8[1m]",
      }),
    ).toEqual({ tokens: 1_000_000, known: true });
    expect(
      destinationContextTokens({ providerId: "codex", model: "gpt-5" }),
    ).toEqual({
      tokens: 272_000,
      known: true,
    });
    expect(
      destinationContextTokens({ providerId: "acme", model: "acme-large" }),
    ).toEqual({ tokens: 128_000, known: false });
  });

  it("uses a tenth of the window, within the plugin and server limits", () => {
    expect(
      handoffBudgetChars({ providerId: "acme", model: "acme-large" }, 124_000),
    ).toBe(44_800);
    expect(
      handoffBudgetChars({ providerId: "codex", model: "gpt-5" }, 124_000),
    ).toBe(60_000);
    expect(
      handoffBudgetChars({ providerId: "codex", model: "gpt-5" }, 9_000),
    ).toBe(9_000);
  });
});

describe("readHistory", () => {
  it("reads every message once in pages and keeps the agent-context window", async () => {
    const { sdk, state } = createFakeSwitchSdk([
      ...evenRows(60),
      { messageSeq: 130, role: "user", initiator: "user", text: "late" },
    ]);
    const progress: [number, number][] = [];

    const messages = await readHistory(sdk, {
      threadId: "thr_1",
      afterSequence: 10,
      throughSequence: 100,
      onProgress: (read, total) => progress.push([read, total]),
    });

    expect(messages.map((message) => message.seq)).toEqual(
      Array.from({ length: 45 }, (_, index) => 12 + index * 2),
    );
    expect(state.messageCalls).toEqual([12, 54, 96]);
    expect(progress.at(-1)).toEqual([45, 45]);
    expect(messages[0]).toEqual({
      seq: 12,
      role: "assistant",
      fromUser: false,
      text: "answer 12",
    });
    expect(messages[1]).toEqual({
      seq: 14,
      role: "user",
      fromUser: true,
      text: "ask 14",
    });
  });

  it("stops when the caller aborts", async () => {
    const { sdk } = createFakeSwitchSdk(evenRows(60));
    const abort = new AbortController();
    abort.abort(new Error("closed"));

    await expect(
      readHistory(sdk, {
        threadId: "thr_1",
        afterSequence: 0,
        throughSequence: 200,
        signal: abort.signal,
      }),
    ).rejects.toThrow("closed");
  });
});

describe("prepareSwitch", () => {
  it("prepares the handoff from the checked snapshot after the latest context clear", async () => {
    const { sdk, state } = createFakeSwitchSdk(evenRows(60));
    state.check = makeCheck({
      snapshotSequence: 40,
      contextBoundarySequence: 20,
    });

    const prepared = await prepareSwitch(sdk, {
      threadId: "thr_1",
      target: { providerId: "claude-code", model: "claude-opus-4-8" },
    });

    expect(prepared.check.snapshotSequence).toBe(40);
    expect(prepared.budgetChars).toBe(60_000);
    expect(prepared.contextKnown).toBe(true);
    expect(prepared.stats.messagesRead).toBe(10);
    expect(prepared.handoff).toContain("Thread: thr_1\n");
    expect(prepared.handoff).toContain("## Original goal [#22]\nask 22");
    expect(prepared.handoff).toContain("### [#40] Agent\nanswer 40");
    expect(prepared.handoff).not.toContain("ask 18");
    expect(prepared.handoff).not.toContain("ask 42");
  });

  it("leaves the thread title out, so a fallback title cannot leak a secret or cleared text", async () => {
    const { sdk } = createFakeSwitchSdk([
      {
        messageSeq: 2,
        role: "user",
        initiator: "user",
        text: FALLBACK_TITLE_WITH_SECRET,
      },
      { messageSeq: 4, role: "assistant", text: "Deploying now." },
    ]);

    const prepared = await prepareSwitch(sdk, {
      threadId: "thr_1",
      target: { providerId: "claude-code", model: "claude-opus-4-8" },
    });

    expect(prepared.handoff).not.toContain("sk-proj-");
    expect(prepared.handoff).toContain("Deploy with key [redacted]");
    expect(prepared.stats.redactions).toBeGreaterThan(0);
  });
});
