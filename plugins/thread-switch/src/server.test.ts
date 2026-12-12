import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import {
  createFakeSwitchSdk,
  evenRows,
  makeCheck,
} from "./fake-sdk.test-support";
import { registerThreadSwitchCli } from "./server";

const TARGET = ["--provider", "claude-code", "--model", "claude-opus-4-8"];

function setup() {
  const fake = createFakePluginHost({ pluginId: "bb--thread-switch" });
  const { sdk, state } = createFakeSwitchSdk(evenRows(10));
  state.check = makeCheck({ snapshotSequence: 20 });
  registerThreadSwitchCli(fake.bb, sdk);
  return { harness: fake.harness, state };
}

describe("thread-switch CLI", () => {
  it("check exits 1 and names each blocker", async () => {
    const { harness, state } = setup();
    state.check = makeCheck({
      blockers: [
        { code: "thread_busy", message: "The thread is running a turn." },
        { code: "queued_messages", message: "The thread has queued messages." },
      ],
    });

    const result = await harness.behavior.runCli(["check", "thr_1", ...TARGET]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("From: codex · gpt-5");
    expect(result.stdout).toContain("To:   claude-code · claude-opus-4-8");
    expect(result.stdout).toContain(
      "- thread_busy: The thread is running a turn.",
    );
    expect(result.stdout).toContain(
      "- queued_messages: The thread has queued messages.",
    );
  });

  it("preview changes nothing and prints the snapshot with the handoff", async () => {
    const { harness, state } = setup();

    const result = await harness.behavior.runCli([
      "preview",
      "thr_1",
      ...TARGET,
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body.check.snapshotSequence).toBe(20);
    expect(body.handoff).toContain("## Original goal [#2]\nask 2");
    expect(body.stats.messagesRead).toBe(10);
    expect(state.switchCalls).toEqual([]);
  });

  it("apply prepares the handoff and switches against the checked snapshot", async () => {
    const { harness, state } = setup();

    const result = await harness.behavior.runCli([
      "apply",
      "thr_1",
      ...TARGET,
      "--reasoning",
      "high",
      "--request-id",
      "retry-key",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "Switched thr_1 from codex · gpt-5 to claude-code · claude-opus-4-8. The next message starts a new session.",
    );
    expect(state.switchCalls).toHaveLength(1);
    expect(state.switchCalls[0]).toMatchObject({
      threadId: "thr_1",
      providerId: "claude-code",
      model: "claude-opus-4-8",
      reasoningLevel: "high",
      requestId: "retry-key",
      expectedSnapshotSequence: 20,
    });
    expect(state.switchCalls[0]?.handoff).toContain("# Thread handoff");
  });

  it("apply sends an edited handoff as given", async () => {
    const { harness, state } = setup();

    const result = await harness.behavior.runCli([
      "apply",
      "thr_1",
      ...TARGET,
      "--handoff",
      "Edited summary",
      "--snapshot",
      "17",
    ]);

    expect(result.exitCode).toBe(0);
    expect(state.messageCalls).toEqual([]);
    expect(state.switchCalls[0]).toMatchObject({
      handoff: "Edited summary",
      expectedSnapshotSequence: 17,
    });
    expect(state.switchCalls[0]?.requestId).toMatch(/^thread-switch-/u);
  });

  it("apply keeps a given snapshot when it prepares the handoff", async () => {
    const { harness, state } = setup();

    const result = await harness.behavior.runCli([
      "apply",
      "thr_1",
      ...TARGET,
      "--snapshot",
      "17",
    ]);

    expect(result.exitCode).toBe(0);
    expect(state.messageCalls.length).toBeGreaterThan(0);
    expect(state.switchCalls[0]?.expectedSnapshotSequence).toBe(17);
    expect(state.switchCalls[0]?.handoff).toContain("# Thread handoff");
  });

  it("apply refuses an edited handoff without its snapshot", async () => {
    const { harness, state } = setup();

    const result = await harness.behavior.runCli([
      "apply",
      "thr_1",
      ...TARGET,
      "--handoff",
      "Edited summary",
      "--json",
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(JSON.parse(result.stdout).error.code).toBe("missing_required");
    expect(result.stderr).toContain("--handoff needs --snapshot");
    expect(state.switchCalls).toEqual([]);
  });

  it("apply stops on blockers before it switches", async () => {
    const { harness, state } = setup();
    state.check = makeCheck({
      blockers: [
        { code: "thread_busy", message: "The thread is running a turn." },
      ],
    });

    const result = await harness.behavior.runCli([
      "apply",
      "thr_1",
      ...TARGET,
      "--json",
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(JSON.parse(result.stdout).error.code).toBe("switch_blocked");
    expect(state.switchCalls).toEqual([]);
  });

  it("apply lets the server answer a retry after the switch applied", async () => {
    const { harness, state } = setup();
    state.check = makeCheck({
      blockers: [
        {
          code: "same_provider_and_model",
          message: "Thread already uses this provider and model.",
        },
      ],
    });
    state.switchAlreadyApplied = true;

    const result = await harness.behavior.runCli([
      "apply",
      "thr_1",
      ...TARGET,
      "--request-id",
      "req-retry",
    ]);

    expect(result.exitCode).toBe(0);
    expect(state.switchCalls[0]?.requestId).toBe("req-retry");
    expect(result.stdout).toContain("Already switched thr_1");
  });

  it("apply names the request id to retry when the switch fails", async () => {
    const { harness, state } = setup();
    state.switchError = new Error(
      "Thread changed since the check (stale_snapshot)",
    );

    const result = await harness.behavior.runCli([
      "apply",
      "thr_1",
      ...TARGET,
      "--request-id",
      "retry-key",
      "--json",
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(JSON.parse(result.stdout).error.code).toBe("switch_failed");
    expect(result.stderr).toContain("stale_snapshot");
    expect(result.stderr).toContain("--request-id retry-key");
  });
});
