import {
  getLastStoredProviderThreadId,
  getLatestThreadSequence,
  getThread,
} from "@bb/db";
import {
  THREAD_PROVIDER_COMMANDS_STATE_KIND,
  THREAD_PROVIDER_SWITCH_OPERATION,
  THREAD_SESSION_OPTIONS_STATE_KIND,
  THREAD_SESSION_OPTION_SELECTIONS_STATE_KIND,
  threadScope,
  turnScope,
  type AvailableModel,
  type PromptInput,
} from "@bb/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDeferredFirstTurnContext } from "../../src/services/threads/deferred-first-turn-context.js";
import { resolvePendingProviderSwitchHandoff } from "../../src/services/threads/provider-switch-handoff.js";
import { runThreadLifecycleTransaction } from "../../src/services/threads/lifecycle/run.js";
import {
  readThreadContextWindowUsage,
  readThreadHeadState,
} from "../../src/services/threads/thread-head-state.js";
import { resolvePendingThreadSessionOptions } from "../../src/services/threads/thread-session-options.js";
import { availableModelFixture } from "../helpers/available-models.js";
import {
  EMPTY_WORKSPACE_AGENT_CONTEXT,
  registerHostRpcResponder,
  type HostRpcHandlerResult,
} from "../helpers/host-rpc.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedProjectWithSource,
  seedQueuedMessage,
  seedThread,
  seedThreadIdentity,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

afterEach(() => vi.restoreAllMocks());

const MODELS: Record<
  string,
  { models: AvailableModel[]; selectedOnlyModels: AvailableModel[] }
> = {
  codex: {
    models: [
      availableModelFixture({
        model: "gpt-5",
        reasoningLevels: ["low", "medium", "high"],
        isDefault: true,
      }),
    ],
    selectedOnlyModels: [],
  },
  "claude-code": {
    models: [
      availableModelFixture({
        model: "claude-opus-4-8",
        reasoningLevels: ["low", "medium", "high"],
        isDefault: true,
      }),
      // ACP catalogs report no per-model reasoning efforts.
      availableModelFixture({ model: "claude-acp", reasoningLevels: [] }),
    ],
    selectedOnlyModels: [],
  },
};

function seedFixture(harness: TestAppHarness) {
  const { host, session } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const thread = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    providerId: "codex",
    status: "idle",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: "provider-a-original",
    threadId: thread.id,
  });
  return { environment, host, session, thread };
}

type Fixture = ReturnType<typeof seedFixture>;

function registerResponder(
  harness: TestAppHarness,
  fixture: Fixture,
  options: { failStarts?: number } = {},
) {
  let starts = 0;
  let failStarts = options.failStarts ?? 0;
  return registerHostRpcResponder(harness, {
    hostId: fixture.host.id,
    sessionId: fixture.session.id,
    handle: async ({ command }): Promise<HostRpcHandlerResult> => {
      switch (command.type) {
        case "provider.list_models":
          return {
            ok: true,
            result: MODELS[command.providerId] ?? {
              models: [],
              selectedOnlyModels: [],
            },
          };
        case "thread.stop":
          return { ok: true, result: { providerCheckpointId: null } };
        case "thread.start":
          if (failStarts > 0) {
            failStarts -= 1;
            return {
              ok: false,
              errorCode: "provider_start_failed",
              errorMessage: "Provider could not start",
            };
          }
          starts += 1;
          return {
            ok: true,
            result: { providerThreadId: `provider-session-${starts}` },
          };
        case "turn.submit":
          return { ok: true, result: { trace: { spans: [] } } };
        case "host.read_workspace_agent_context":
          return { ok: true, result: EMPTY_WORKSPACE_AGENT_CONTEXT };
        default:
          throw new Error(`Unexpected command: ${command.type}`);
      }
    },
  });
}

type Responder = ReturnType<typeof registerResponder>;

async function failedTurn(harness: TestAppHarness, threadId: string) {
  const response = await harness.app.request(`/api/v1/threads/${threadId}`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { failedTurn: unknown }).failedTurn;
}

function postJson(harness: TestAppHarness, path: string, body: unknown) {
  return harness.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

interface CheckBody {
  snapshotSequence: number;
  contextBoundarySequence: number;
  blockers: { code: string }[];
  destination: { providerId: string; model: string };
  source: { providerId: string };
}

async function check(
  harness: TestAppHarness,
  threadId: string,
  target: { providerId: string; model: string; reasoningLevel?: string },
): Promise<CheckBody> {
  const response = await postJson(
    harness,
    `/api/v1/threads/${threadId}/provider-switch/check`,
    target,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as CheckBody;
}

async function switchTo(
  harness: TestAppHarness,
  threadId: string,
  args: {
    providerId: string;
    model: string;
    handoff: string;
    requestId: string;
    expectedSnapshotSequence?: number;
  },
) {
  const expectedSnapshotSequence =
    args.expectedSnapshotSequence ??
    (
      await check(harness, threadId, {
        providerId: args.providerId,
        model: args.model,
      })
    ).snapshotSequence;
  return postJson(harness, `/api/v1/threads/${threadId}/provider-switch`, {
    providerId: args.providerId,
    model: args.model,
    requestId: args.requestId,
    expectedSnapshotSequence,
    handoff: args.handoff,
  });
}

function send(harness: TestAppHarness, threadId: string, text: string) {
  return postJson(harness, `/api/v1/threads/${threadId}/send`, {
    mode: "steer",
    input: [{ type: "text", text }],
  });
}

function commands(responder: Responder, type: string) {
  return responder.requests
    .map(({ command }) => command)
    .filter((command) => command.type === type);
}

function inputTexts(command: { input?: PromptInput[] } | undefined): string[] {
  return (command?.input ?? []).flatMap((item) =>
    item.type === "text" ? [item.text] : [],
  );
}

/**
 * Plays the daemon events for the latest dispatch: a new session identity
 * for `thread.start`, then turn start, input acceptance and completion.
 */
function completeDispatchedTurn(
  harness: TestAppHarness,
  fixture: Fixture,
  responder: Responder,
  args: { providerThreadId: string; turnId: string },
) {
  const threadId = fixture.thread.id;
  const environmentId = fixture.environment.id;
  const { providerThreadId, turnId } = args;
  const dispatched = responder.requests
    .map(({ command }) => command)
    .filter(
      (command) =>
        command.type === "thread.start" || command.type === "turn.submit",
    )
    .at(-1) as { type: string; requestId: string } | undefined;
  if (!dispatched) throw new Error("No turn was dispatched");
  const nextSequence = () =>
    getLatestThreadSequence(harness.db, { threadId }) + 1;
  if (dispatched.type === "thread.start") {
    seedThreadIdentity(harness.deps, {
      environmentId,
      providerThreadId,
      threadId,
    });
  }
  seedTurnStarted(harness.deps, {
    environmentId,
    providerThreadId,
    threadId,
    turnId,
  });
  seedEvent(harness.deps, {
    threadId,
    environmentId,
    providerThreadId,
    sequence: nextSequence(),
    type: "turn/input/accepted",
    scope: turnScope(turnId),
    data: { providerThreadId, clientRequestId: dispatched.requestId },
  });
  seedEvent(harness.deps, {
    threadId,
    environmentId,
    providerThreadId,
    sequence: nextSequence(),
    type: "turn/completed",
    scope: turnScope(turnId),
    data: { providerThreadId, status: "completed" },
  });
  runThreadLifecycleTransaction(harness.deps, threadId, {
    type: "turn.completed",
    turnId,
    status: "completed",
  });
}

describe("thread provider switch", () => {
  it("reports blockers without changing the thread", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      registerResponder(harness, fixture);
      const threadId = fixture.thread.id;

      const sameProvider = await check(harness, threadId, {
        providerId: "codex",
        model: "gpt-5",
      });
      expect(sameProvider.blockers.map(({ code }) => code)).toContain(
        "same_provider_and_model",
      );

      const unknownModel = await check(harness, threadId, {
        providerId: "claude-code",
        model: "claude-unknown",
      });
      expect(unknownModel.blockers.map(({ code }) => code)).toContain(
        "model_unavailable",
      );

      const unknownProvider = await check(harness, threadId, {
        providerId: "no-such-provider",
        model: "x",
      });
      expect(unknownProvider.blockers.map(({ code }) => code)).toContain(
        "provider_unavailable",
      );

      seedQueuedMessage(harness.deps, {
        threadId,
        content: textInput("Queued with the old model"),
      });
      const queued = await check(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
      });
      expect(queued.blockers.map(({ code }) => code)).toEqual([
        "queued_messages",
      ]);
      const refused = await switchTo(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "summary",
        requestId: "switch-queued",
        expectedSnapshotSequence: queued.snapshotSequence,
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "queued_messages" });
      expect(getThread(harness.db, threadId)?.providerId).toBe("codex");
      expect(getLastStoredProviderThreadId(harness.db, threadId)).toBe(
        "provider-a-original",
      );
    });
  });

  it("refuses a stale snapshot and leaves the thread usable", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      const responder = registerResponder(harness, fixture);
      const threadId = fixture.thread.id;
      const target = { providerId: "claude-code", model: "claude-opus-4-8" };
      const before = await check(harness, threadId, target);

      // A turn runs after the preview was prepared.
      expect((await send(harness, threadId, "Unseen message")).status).toBe(
        200,
      );
      await vi.waitFor(() =>
        expect(commands(responder, "turn.submit")).toHaveLength(1),
      );
      completeDispatchedTurn(harness, fixture, responder, {
        providerThreadId: "provider-a-original",
        turnId: "turn-a1",
      });

      const response = await switchTo(harness, threadId, {
        ...target,
        handoff: "outdated summary",
        requestId: "switch-stale",
        expectedSnapshotSequence: before.snapshotSequence,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "stale_snapshot" });
      expect(getThread(harness.db, threadId)?.providerId).toBe("codex");
      expect(commands(responder, "thread.stop")).toEqual([]);
      expect(getLastStoredProviderThreadId(harness.db, threadId)).toBe(
        "provider-a-original",
      );
    });
  });

  it("switches A→B→A with a fresh session each time and delivers each handoff once", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      const responder = registerResponder(harness, fixture);
      const threadId = fixture.thread.id;

      const first = await switchTo(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "HANDOFF-TO-CLAUDE",
        requestId: "switch-1",
      });
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as {
        alreadyApplied: boolean;
        switchSequence: number;
      };
      expect(firstBody).toMatchObject({
        alreadyApplied: false,
        fromProviderId: "codex",
        toProviderId: "claude-code",
        toModel: "claude-opus-4-8",
      });
      expect(commands(responder, "thread.stop")).toHaveLength(1);
      expect(getThread(harness.db, threadId)).toMatchObject({
        providerId: "claude-code",
        modelOverride: "claude-opus-4-8",
      });
      // The old provider session is no longer the stored identity.
      expect(getLastStoredProviderThreadId(harness.db, threadId)).toBeNull();

      // A retried request with the same id does not apply twice.
      const retried = await postJson(
        harness,
        `/api/v1/threads/${threadId}/provider-switch`,
        {
          providerId: "claude-code",
          model: "claude-opus-4-8",
          requestId: "switch-1",
          expectedSnapshotSequence: 0,
          handoff: "HANDOFF-TO-CLAUDE",
        },
      );
      expect(retried.status).toBe(200);
      expect(await retried.json()).toMatchObject({
        alreadyApplied: true,
        switchSequence: firstBody.switchSequence,
      });
      expect(commands(responder, "thread.stop")).toHaveLength(1);

      expect((await send(harness, threadId, "Continue on B")).status).toBe(200);
      await vi.waitFor(() =>
        expect(commands(responder, "thread.start")).toHaveLength(1),
      );
      expect(commands(responder, "turn.submit")).toEqual([]);
      const startB = commands(responder, "thread.start")[0] as {
        providerId: string;
        input: PromptInput[];
      };
      expect(startB.providerId).toBe("claude-code");
      const startBTexts = inputTexts(startB);
      expect(
        startBTexts.filter((t) => t.includes("HANDOFF-TO-CLAUDE")),
      ).toHaveLength(1);
      expect(startBTexts.at(-1)).toBe("Continue on B");

      completeDispatchedTurn(harness, fixture, responder, {
        providerThreadId: "provider-session-1",
        turnId: "turn-b1",
      });
      expect(
        resolvePendingProviderSwitchHandoff(harness.db, threadId),
      ).toBeNull();
      expect(getThread(harness.db, threadId)?.status).toBe("idle");

      // A second message on B resumes B's session without the handoff.
      expect(getLastStoredProviderThreadId(harness.db, threadId)).toBe(
        "provider-session-1",
      );
      expect((await send(harness, threadId, "Second on B")).status).toBe(200);
      await vi.waitFor(() =>
        expect(commands(responder, "turn.submit")).toHaveLength(1),
      );
      const submitB = commands(responder, "turn.submit")[0] as {
        input: PromptInput[];
      };
      expect(inputTexts(submitB).join("\n")).not.toContain("HANDOFF-TO-CLAUDE");
      completeDispatchedTurn(harness, fixture, responder, {
        providerThreadId: "provider-session-1",
        turnId: "turn-b2",
      });

      const back = await switchTo(harness, threadId, {
        providerId: "codex",
        model: "gpt-5",
        handoff: "HANDOFF-BACK-TO-CODEX",
        requestId: "switch-2",
      });
      expect(back.status).toBe(200);
      expect(getLastStoredProviderThreadId(harness.db, threadId)).toBeNull();

      expect((await send(harness, threadId, "Back on A")).status).toBe(200);
      await vi.waitFor(() =>
        expect(commands(responder, "thread.start")).toHaveLength(2),
      );
      // Never resumes either earlier session.
      expect(commands(responder, "turn.submit")).toHaveLength(1);
      const startA = commands(responder, "thread.start")[1] as {
        providerId: string;
        input: PromptInput[];
      };
      expect(startA.providerId).toBe("codex");
      const startATexts = inputTexts(startA).join("\n");
      expect(startATexts).toContain("HANDOFF-BACK-TO-CODEX");
      expect(startATexts).not.toContain("HANDOFF-TO-CLAUDE");
      completeDispatchedTurn(harness, fixture, responder, {
        providerThreadId: "provider-session-2",
        turnId: "turn-a2",
      });
      expect(getLastStoredProviderThreadId(harness.db, threadId)).toBe(
        "provider-session-2",
      );
      expect(
        resolvePendingProviderSwitchHandoff(harness.db, threadId),
      ).toBeNull();
    });
  });

  it("keeps the handoff pending until a turn starts, also after a restart", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      registerResponder(harness, fixture);
      const threadId = fixture.thread.id;
      const response = await switchTo(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "DURABLE-HANDOFF",
        requestId: "switch-durable",
      });
      expect(response.status).toBe(200);

      // The handoff reads only from the stored event, so a restart keeps it.
      const pending = resolvePendingProviderSwitchHandoff(harness.db, threadId);
      expect(pending).not.toBeNull();
      expect(JSON.stringify(pending?.input)).toContain("DURABLE-HANDOFF");

      const merged = resolveDeferredFirstTurnContext(harness.db, threadId);
      expect(merged?.requestSequence).toBe(pending?.switchSequence);
      expect(JSON.stringify(merged?.input)).toContain("DURABLE-HANDOFF");
    });
  });

  it("refuses edit of turns from before the switch", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      const responder = registerResponder(harness, fixture);
      const threadId = fixture.thread.id;
      const sent = await send(harness, threadId, "Before the switch");
      expect(sent.status).toBe(200);
      const { messageSequence: requestSequence } = (await sent.json()) as {
        messageSequence: number;
      };
      await vi.waitFor(() =>
        expect(commands(responder, "turn.submit")).toHaveLength(1),
      );
      completeDispatchedTurn(harness, fixture, responder, {
        providerThreadId: "provider-a-original",
        turnId: "turn-a1",
      });

      const response = await switchTo(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "summary",
        requestId: "switch-edit",
      });
      expect(response.status).toBe(200);

      const edit = await postJson(
        harness,
        `/api/v1/threads/${threadId}/edit-message`,
        {
          input: [{ type: "text", text: "Edited" }],
          operationId: "edit-before-switch",
          expectedRequestSequence: requestSequence,
        },
      );
      expect(edit.status).toBe(409);
      expect(await edit.json()).toMatchObject({ code: "provider_switched" });
      expect(getThread(harness.db, threadId)?.providerId).toBe("claude-code");
    });
  });
});

describe("provider switch event", () => {
  it("records a visible operation marker", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      registerResponder(harness, fixture);
      const threadId = fixture.thread.id;
      const response = await switchTo(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "summary",
        requestId: "switch-marker",
      });
      expect(response.status).toBe(200);
      const events = await harness.app.request(
        `/api/v1/threads/${threadId}/events`,
      );
      const text = await events.text();
      expect(text).toContain(THREAD_PROVIDER_SWITCH_OPERATION);
      expect(text).toContain("Switched from codex");
    });
  });
});

describe("provider switch with failed and earlier turns", () => {
  it("re-delivers the handoff exactly once after a failed first start", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      const responder = registerResponder(harness, fixture, { failStarts: 1 });
      const threadId = fixture.thread.id;
      const switched = await switchTo(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "HANDOFF-FAILED-START",
        requestId: "switch-failed-start",
      });
      expect(switched.status).toBe(200);

      await send(harness, threadId, "First on B");
      await vi.waitFor(() =>
        expect(commands(responder, "thread.start")).toHaveLength(1),
      );
      await vi.waitFor(() =>
        expect(getThread(harness.db, threadId)?.status).toBe("error"),
      );
      expect(
        resolvePendingProviderSwitchHandoff(harness.db, threadId),
      ).not.toBeNull();

      const retry = await postJson(
        harness,
        `/api/v1/threads/${threadId}/retry`,
        {},
      );
      expect(retry.status).toBe(200);
      await vi.waitFor(() =>
        expect(commands(responder, "thread.start")).toHaveLength(2),
      );
      const texts = inputTexts(
        commands(responder, "thread.start")[1] as { input: PromptInput[] },
      );
      expect(
        texts.filter((text) => text.includes("HANDOFF-FAILED-START")),
      ).toHaveLength(1);
      expect(texts.at(-1)).toBe("First on B");
    });
  });

  it("refuses retry and fork of turns from before the switch", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      const responder = registerResponder(harness, fixture);
      const threadId = fixture.thread.id;
      expect((await send(harness, threadId, "Fails on A")).status).toBe(200);
      await vi.waitFor(() =>
        expect(commands(responder, "turn.submit")).toHaveLength(1),
      );
      const providerThreadId = "provider-a-original";
      seedTurnStarted(harness.deps, {
        environmentId: fixture.environment.id,
        providerThreadId,
        threadId,
        turnId: "turn-a-failed",
      });
      seedEvent(harness.deps, {
        threadId,
        environmentId: fixture.environment.id,
        providerThreadId,
        sequence: getLatestThreadSequence(harness.db, { threadId }) + 1,
        type: "turn/completed",
        scope: turnScope("turn-a-failed"),
        data: { providerThreadId, status: "failed" },
      });
      runThreadLifecycleTransaction(harness.deps, threadId, {
        type: "turn.completed",
        turnId: "turn-a-failed",
        status: "failed",
      });
      expect(getThread(harness.db, threadId)?.status).toBe("error");
      const beforeSwitchSequence = getLatestThreadSequence(harness.db, {
        threadId,
      });

      const switched = await switchTo(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "summary",
        requestId: "switch-after-failure",
      });
      expect(switched.status).toBe(200);

      // The failed turn ran on the old session, so the thread offers no retry.
      expect(await failedTurn(harness, threadId)).toBeNull();
      const retry = await postJson(
        harness,
        `/api/v1/threads/${threadId}/retry`,
        {},
      );
      expect(retry.status).toBe(409);
      expect(await retry.json()).toMatchObject({ code: "provider_switched" });

      const fork = await postJson(harness, "/api/v1/threads/fork", {
        sourceThreadId: threadId,
        sourceSeqEnd: beforeSwitchSequence,
      });
      expect(fork.status).toBe(400);
      expect(await fork.json()).toMatchObject({
        code: "fork_source_session_unavailable",
        message: expect.stringContaining("switched provider"),
      });
      expect(commands(responder, "thread.start")).toEqual([]);
    });
  });
});

describe("provider switch boundaries", () => {
  it("drops a pending handoff when the context is cleared after the switch", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      const responder = registerResponder(harness, fixture);
      const threadId = fixture.thread.id;
      const switched = await switchTo(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "HANDOFF-BEFORE-CLEAR",
        requestId: "switch-then-clear",
      });
      expect(switched.status).toBe(200);

      const cleared = await postJson(
        harness,
        `/api/v1/threads/${threadId}/context/clear`,
        {},
      );
      expect(cleared.status).toBe(200);
      expect(
        resolvePendingProviderSwitchHandoff(harness.db, threadId),
      ).toBeNull();
      expect(resolveDeferredFirstTurnContext(harness.db, threadId)).toBeNull();

      expect((await send(harness, threadId, "After clear")).status).toBe(200);
      await vi.waitFor(() =>
        expect(commands(responder, "thread.start")).toHaveLength(1),
      );
      const texts = inputTexts(
        commands(responder, "thread.start")[0] as { input: PromptInput[] },
      );
      expect(texts.join("\n")).not.toContain("HANDOFF-BEFORE-CLEAR");
      expect(texts.at(-1)).toBe("After clear");
    });
  });

  it("carries only the latest handoff after a failed start and a second switch", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      const responder = registerResponder(harness, fixture, { failStarts: 1 });
      const threadId = fixture.thread.id;
      expect(
        (
          await switchTo(harness, threadId, {
            providerId: "claude-code",
            model: "claude-opus-4-8",
            handoff: "HANDOFF-A-TO-B",
            requestId: "switch-a-b",
          })
        ).status,
      ).toBe(200);
      await send(harness, threadId, "Fails on B");
      await vi.waitFor(() =>
        expect(getThread(harness.db, threadId)?.status).toBe("error"),
      );

      expect(
        (
          await switchTo(harness, threadId, {
            providerId: "codex",
            model: "gpt-5",
            handoff: "HANDOFF-B-TO-C",
            requestId: "switch-b-c",
          })
        ).status,
      ).toBe(200);
      const deferred = JSON.stringify(
        resolveDeferredFirstTurnContext(harness.db, threadId)?.input,
      );
      expect(deferred).toContain("HANDOFF-B-TO-C");
      expect(deferred).not.toContain("HANDOFF-A-TO-B");
      expect(deferred).not.toContain("Fails on B");
      expect(await failedTurn(harness, threadId)).toBeNull();

      // The composer sends with `steer-if-active`, which accepts an errored thread.
      const sendC = await postJson(
        harness,
        `/api/v1/threads/${threadId}/send`,
        {
          mode: "steer-if-active",
          input: [{ type: "text", text: "First on C" }],
        },
      );
      expect(sendC.status).toBe(200);
      await vi.waitFor(() =>
        expect(commands(responder, "thread.start")).toHaveLength(2),
      );
      const texts = inputTexts(
        commands(responder, "thread.start")[1] as {
          providerId: string;
          input: PromptInput[];
        },
      );
      expect(texts.filter((t) => t.includes("HANDOFF-B-TO-C"))).toHaveLength(1);
      expect(texts.join("\n")).not.toContain("HANDOFF-A-TO-B");
      expect(texts.join("\n")).not.toContain("Fails on B");
      expect(texts.at(-1)).toBe("First on C");
    });
  });

  it("tells open composers to reload the default execution options", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      registerResponder(harness, fixture);
      const notify = vi.spyOn(harness.deps.hub, "notifyThread");
      const switched = await switchTo(harness, fixture.thread.id, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "summary",
        requestId: "switch-notify",
      });
      expect(switched.status).toBe(200);
      expect(notify).toHaveBeenCalledWith(
        fixture.thread.id,
        expect.arrayContaining(["environment-changed"]),
        expect.anything(),
      );
    });
  });

  it("reports the latest switch with the default execution options", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      registerResponder(harness, fixture);
      const threadId = fixture.thread.id;
      const readDefaults = async () => {
        const response = await harness.app.request(
          `/api/v1/threads/${threadId}/default-execution-options`,
        );
        expect(response.status).toBe(200);
        return response.json();
      };
      await expect(readDefaults()).resolves.toMatchObject({
        providerId: "codex",
        providerSwitchSequence: 0,
      });

      const first = await switchTo(harness, threadId, {
        providerId: "claude-code",
        model: "claude-opus-4-8",
        handoff: "summary",
        requestId: "switch-defaults-1",
      });
      expect(first.status).toBe(200);
      const { switchSequence } = (await first.json()) as {
        switchSequence: number;
      };
      expect(switchSequence).toBeGreaterThan(0);
      await expect(readDefaults()).resolves.toMatchObject({
        model: "claude-opus-4-8",
        providerId: "claude-code",
        providerSwitchSequence: switchSequence,
      });
    });
  });

  it("hides state that the previous provider reported", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      registerResponder(harness, fixture);
      const threadId = fixture.thread.id;
      const providerThreadId = "provider-a-original";
      const seed = (
        type:
          | "thread/extensionState/updated"
          | "thread/contextWindowUsage/updated"
          | "provider/modelFallback",
        data: Record<string, unknown>,
      ) =>
        seedEvent(harness.deps, {
          threadId,
          environmentId: fixture.environment.id,
          providerThreadId,
          sequence: getLatestThreadSequence(harness.db, { threadId }) + 1,
          type,
          scope:
            type === "provider/modelFallback"
              ? turnScope("turn-a")
              : threadScope(),
          data,
        });
      seed("thread/extensionState/updated", {
        kind: THREAD_SESSION_OPTIONS_STATE_KIND,
        payload: {
          options: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              value: "medium",
              values: [
                { id: "medium", label: "Medium" },
                { id: "high", label: "High" },
              ],
            },
          ],
        },
      });
      seed("thread/extensionState/updated", {
        kind: THREAD_SESSION_OPTION_SELECTIONS_STATE_KIND,
        payload: { selections: { effort: "high" } },
      });
      seed("thread/extensionState/updated", {
        kind: THREAD_PROVIDER_COMMANDS_STATE_KIND,
        payload: { commands: [{ name: "old-command", description: "Old" }] },
      });
      seed("thread/contextWindowUsage/updated", {
        contextWindowUsage: {
          usedTokens: 150_000,
          modelContextWindow: 200_000,
          estimated: false,
        },
      });
      seed("provider/modelFallback", {
        threadId,
        providerThreadId,
        originalModel: "gpt-5",
        fallbackModel: "gpt-5-mini",
        reason: "provider",
        message: "Switched to gpt-5-mini.",
      });
      const options = {
        compactionOfferEnabled: false,
        extensionStateKinds: [],
        planCommand: null,
      } as const;
      const before = readThreadHeadState(
        harness.db,
        getThread(harness.db, threadId)!,
        options,
      );
      expect(before.sessionOptions).not.toBeNull();
      expect(before.providerCommands).not.toBeNull();
      expect(before.modelFallback).not.toBeNull();
      expect(
        readThreadContextWindowUsage(harness.db, {
          compactionOfferEnabled: false,
          threadId,
        }),
      ).not.toBeNull();
      expect(resolvePendingThreadSessionOptions(harness.db, threadId)).toEqual({
        effort: "high",
      });

      expect(
        (
          await switchTo(harness, threadId, {
            providerId: "claude-code",
            model: "claude-opus-4-8",
            handoff: "summary",
            requestId: "switch-state",
          })
        ).status,
      ).toBe(200);

      const after = readThreadHeadState(
        harness.db,
        getThread(harness.db, threadId)!,
        options,
      );
      expect(after.sessionOptions).toBeNull();
      expect(after.providerCommands).toBeNull();
      expect(after.modelFallback).toBeNull();
      expect(
        readThreadContextWindowUsage(harness.db, {
          compactionOfferEnabled: false,
          threadId,
        }),
      ).toBeNull();
      expect(resolvePendingThreadSessionOptions(harness.db, threadId)).toEqual(
        {},
      );
    });
  });

  it("checks a reasoning level against provider levels when the model reports none", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFixture(harness);
      registerResponder(harness, fixture);
      const registry = harness.deps.providerRegistry;
      const original = registry.getServerCapabilities.bind(registry);
      vi.spyOn(registry, "getServerCapabilities").mockImplementation((id) => {
        const capabilities = original(id);
        return id === "claude-code" && capabilities !== null
          ? { ...capabilities, reasoningLevels: ["low", "medium", "high"] }
          : capabilities;
      });
      const target = { providerId: "claude-code", model: "claude-acp" };

      const unsupported = await check(harness, fixture.thread.id, {
        ...target,
        reasoningLevel: "none",
      });
      expect(unsupported.blockers.map(({ code }) => code)).toContain(
        "reasoning_level_unsupported",
      );
      const supported = await check(harness, fixture.thread.id, {
        ...target,
        reasoningLevel: "high",
      });
      expect(supported.blockers).toEqual([]);
    });
  });
});
