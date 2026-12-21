import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnScope,
} from "@bb/domain";
import {
  type TimelineRow,
  threadTimelineResponseSchema,
  timelineTurnSummaryDetailsResponseSchema,
} from "@bb/server-contract";
import { describe, expect, it } from "vitest";
import { readJson } from "../helpers/json.js";
import { seedEvent, seedThreadFixture } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

type TimelineTurnRow = Extract<TimelineRow, { kind: "turn" }>;

describe("public timeline turn summary details", () => {
  it.each([1, 2])(
    "excludes an item completed beyond the requested range (start %s)",
    async (sourceSeqStart) => {
      await withTestHarness(async (harness) => {
        const { environment, thread } = seedThreadFixture(harness);
        const context = {
          threadId: thread.id,
          environmentId: environment.id,
          providerThreadId: "provider-thread-1",
          scope: turnScope("turn-1"),
        };
        seedEvent(harness.deps, {
          ...context,
          sequence: 1,
          type: "turn/started",
          data: {},
        });
        for (const [sequence, id, status] of [
          [2, "long-command", "pending"],
          [3, "short-command", "completed"],
          [4, "long-command", "completed"],
        ] as const) {
          seedEvent(harness.deps, {
            ...context,
            sequence,
            type: status === "pending" ? "item/started" : "item/completed",
            data: {
              item: {
                type: "commandExecution",
                id,
                command: "echo done",
                cwd: "/tmp/test",
                status,
                approvalStatus: null,
                ...(status === "completed"
                  ? { exitCode: 0, aggregatedOutput: "done" }
                  : {}),
              },
            },
          });
        }
        seedEvent(harness.deps, {
          ...context,
          sequence: 5,
          type: "turn/completed",
          data: { status: "completed" },
        });
        const load = async (start: number, end: number) => {
          const response = await harness.app.request(
            `/api/v1/threads/${thread.id}/timeline/turn-summary-details?turnId=turn-1&sourceSeqStart=${start}&sourceSeqEnd=${end}`,
          );
          expect(response.status).toBe(200);
          return timelineTurnSummaryDetailsResponseSchema.parse(
            await readJson(response),
          ).rows;
        };
        const earlier = await load(sourceSeqStart, 3);
        expect(earlier).toEqual([
          expect.objectContaining({
            kind: "work",
            callId: "short-command",
            status: "completed",
          }),
        ]);
        const later = await load(1, 5);
        expect(later).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "work",
              callId: "long-command",
              status: "completed",
              output: "done",
              sourceSeqStart: 2,
              sourceSeqEnd: 4,
            }),
          ]),
        );
      });
    },
  );

  it("hydrates an interaction-only summary range before a user steer", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedThreadFixture(harness);
      const eventContext = {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-thread-1",
      };
      seedEvent(harness.deps, {
        ...eventContext,
        scope: turnScope("turn-1"),
        sequence: 1,
        type: "turn/started",
        data: {},
      });
      for (const [sequence, status] of [
        [2, "pending"],
        [3, "resolved"],
      ] as const) {
        seedEvent(harness.deps, {
          ...eventContext,
          scope: threadScope(),
          sequence,
          type: "system/interaction/lifecycle",
          data: {
            interaction: {
              id: "user-question",
              status,
              statusReason: null,
              origin: {
                kind: "provider",
                providerId: "claude-code",
                providerRequestId: "request-user-question",
              },
              payload: {
                kind: "user_question",
                questions: [
                  {
                    id: "approach",
                    prompt: "Choose an approach",
                    shortLabel: "Approach",
                    multiSelect: false,
                    options: [
                      { value: "simple", label: "Simple" },
                      { value: "full", label: "Full" },
                    ],
                    allowFreeText: false,
                    required: true,
                  },
                ],
              },
              resolution:
                status === "resolved"
                  ? {
                      kind: "user_answer",
                      answers: { approach: { selected: ["simple"] } },
                    }
                  : null,
            },
          },
        });
      }
      const clientRequestId = encodeClientTurnRequestIdNumber({ value: 101 });
      seedEvent(harness.deps, {
        ...eventContext,
        scope: threadScope(),
        sequence: 4,
        type: "client/turn/requested",
        data: {
          direction: "outbound",
          requestId: clientRequestId,
          input: [{ type: "text", text: "Use the simpler approach" }],
          target: { kind: "steer", expectedTurnId: "turn-1" },
          execution: {
            model: "gpt-4o-mini",
            reasoningLevel: "medium",
            permissionMode: "full",
            serviceTier: "fast",
            source: "client/turn/requested",
          },
          initiator: "user",
          senderThreadId: null,
          request: { method: "turn/start", params: {} },
          source: "tell",
        },
      });
      seedEvent(harness.deps, {
        ...eventContext,
        scope: turnScope("turn-1"),
        sequence: 5,
        type: "turn/input/accepted",
        data: { clientRequestId },
      });
      seedEvent(harness.deps, {
        ...eventContext,
        scope: turnScope("turn-1"),
        sequence: 6,
        type: "item/completed",
        data: {
          item: { type: "agentMessage", id: "assistant-1", text: "Done." },
        },
      });
      seedEvent(harness.deps, {
        ...eventContext,
        scope: turnScope("turn-1"),
        sequence: 7,
        type: "turn/completed",
        data: { status: "completed" },
      });
      const timelineResponse = await harness.app.request(
        `/api/v1/threads/${thread.id}/timeline`,
      );
      expect(timelineResponse.status).toBe(200);
      const timeline = threadTimelineResponseSchema.parse(
        await readJson(timelineResponse),
      );
      const turnRow = timeline.rows.find(
        (row): row is TimelineTurnRow =>
          row.kind === "turn" && row.sourceSeqEnd === 3,
      );
      expect(turnRow).toMatchObject({
        turnId: "turn-1",
        sourceSeqStart: 2,
        sourceSeqEnd: 3,
      });
      if (!turnRow) throw new Error("Expected an interaction-only summary");
      const detailsResponse = await harness.app.request(
        `/api/v1/threads/${thread.id}/timeline/turn-summary-details?turnId=${turnRow.turnId}&sourceSeqStart=${turnRow.sourceSeqStart}&sourceSeqEnd=${turnRow.sourceSeqEnd}`,
      );
      expect(detailsResponse.status).toBe(200);
      const details = timelineTurnSummaryDetailsResponseSchema.parse(
        await readJson(detailsResponse),
      );
      expect(details.rows).toEqual([
        expect.objectContaining({
          kind: "work",
          workKind: "question",
          interactionId: "user-question",
          lifecycle: "answered",
          sourceSeqStart: 2,
          sourceSeqEnd: 3,
        }),
      ]);
    });
  });

  it("leaves a plugin form answered after its turn out of that turn's details", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedThreadFixture(harness);
      const eventContext = {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-thread-1",
      };
      const turn = { ...eventContext, scope: turnScope("turn-1") };
      const pluginForm = (sequence: number, status: "pending" | "resolved") =>
        seedEvent(harness.deps, {
          ...eventContext,
          scope: threadScope(),
          sequence,
          type: "system/interaction/lifecycle",
          data: {
            interaction: {
              id: "plugin-decisions",
              status,
              statusReason: null,
              origin: {
                kind: "plugin",
                pluginId: "bb--decisions",
                rendererId: "decisions",
              },
              payload: { kind: "plugin", title: "Pick a storage plan" },
              resolution:
                status === "resolved"
                  ? {
                      kind: "plugin_submitted",
                      description: { title: "Decided: Pick a store → SQLite" },
                    }
                  : null,
            },
          },
        });
      seedEvent(harness.deps, {
        ...turn,
        sequence: 1,
        type: "turn/started",
        data: {},
      });
      seedEvent(harness.deps, {
        ...turn,
        sequence: 2,
        type: "item/completed",
        data: {
          item: {
            type: "commandExecution",
            id: "ask-command",
            command: "echo ask",
            cwd: "/tmp/test",
            status: "completed",
            approvalStatus: null,
            exitCode: 0,
            aggregatedOutput: "ask",
          },
        },
      });
      pluginForm(3, "pending");
      seedEvent(harness.deps, {
        ...turn,
        sequence: 4,
        type: "item/completed",
        data: {
          item: { type: "agentMessage", id: "asked", text: "Asked." },
        },
      });
      seedEvent(harness.deps, {
        ...turn,
        sequence: 5,
        type: "turn/completed",
        data: { status: "completed" },
      });
      pluginForm(6, "resolved");

      const timelineResponse = await harness.app.request(
        `/api/v1/threads/${thread.id}/timeline`,
      );
      const timeline = threadTimelineResponseSchema.parse(
        await readJson(timelineResponse),
      );
      const turnRow = timeline.rows.find(
        (row): row is TimelineTurnRow => row.kind === "turn",
      );
      if (!turnRow) throw new Error("Expected a collapsed turn summary");
      expect(timeline.rows).toContainEqual(
        expect.objectContaining({
          workKind: "form",
          lifecycle: "submitted",
          sourceSeqStart: 6,
        }),
      );
      const detailsResponse = await harness.app.request(
        `/api/v1/threads/${thread.id}/timeline/turn-summary-details?turnId=${turnRow.turnId}&sourceSeqStart=${turnRow.sourceSeqStart}&sourceSeqEnd=${turnRow.sourceSeqEnd}`,
      );
      expect(detailsResponse.status).toBe(200);
      const details = timelineTurnSummaryDetailsResponseSchema.parse(
        await readJson(detailsResponse),
      );
      expect(details.rows).toEqual([
        expect.objectContaining({ kind: "work", callId: "ask-command" }),
      ]);
    });
  });

  it("leaves a plugin form settled mid-turn out of each segment's details", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedThreadFixture(harness);
      const eventContext = {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-thread-1",
      };
      const turn = { ...eventContext, scope: turnScope("turn-1") };
      const pluginForm = (sequence: number, status: "pending" | "resolved") =>
        seedEvent(harness.deps, {
          ...eventContext,
          scope: threadScope(),
          sequence,
          type: "system/interaction/lifecycle",
          data: {
            interaction: {
              id: "plugin-decisions",
              status,
              statusReason: null,
              origin: {
                kind: "plugin",
                pluginId: "bb--decisions",
                rendererId: "decisions",
              },
              payload: { kind: "plugin", title: "Pick a storage plan" },
              resolution:
                status === "resolved"
                  ? {
                      kind: "plugin_submitted",
                      description: { title: "Decided: Pick a store → SQLite" },
                    }
                  : null,
            },
          },
        });
      const command = (sequence: number, id: string) =>
        seedEvent(harness.deps, {
          ...turn,
          sequence,
          type: "item/completed",
          data: {
            item: {
              type: "commandExecution",
              id,
              command: `echo ${id}`,
              cwd: "/tmp/test",
              status: "completed",
              approvalStatus: null,
              exitCode: 0,
              aggregatedOutput: id,
            },
          },
        });
      seedEvent(harness.deps, {
        ...turn,
        sequence: 1,
        type: "turn/started",
        data: {},
      });
      command(2, "before-form");
      pluginForm(3, "pending");
      command(4, "while-waiting");
      pluginForm(5, "resolved");
      command(6, "after-form");
      seedEvent(harness.deps, {
        ...turn,
        sequence: 7,
        type: "item/completed",
        data: {
          item: { type: "agentMessage", id: "done", text: "Done." },
        },
      });
      seedEvent(harness.deps, {
        ...turn,
        sequence: 8,
        type: "turn/completed",
        data: { status: "completed" },
      });

      const timelineResponse = await harness.app.request(
        `/api/v1/threads/${thread.id}/timeline`,
      );
      const timeline = threadTimelineResponseSchema.parse(
        await readJson(timelineResponse),
      );
      expect(timeline.rows).toContainEqual(
        expect.objectContaining({
          workKind: "form",
          lifecycle: "submitted",
          sourceSeqStart: 5,
        }),
      );
      const turnRows = timeline.rows.filter(
        (row): row is TimelineTurnRow => row.kind === "turn",
      );
      const detailCallIds: string[] = [];
      for (const turnRow of turnRows) {
        const detailsResponse = await harness.app.request(
          `/api/v1/threads/${thread.id}/timeline/turn-summary-details?turnId=${turnRow.turnId}&sourceSeqStart=${turnRow.sourceSeqStart}&sourceSeqEnd=${turnRow.sourceSeqEnd}`,
        );
        expect(detailsResponse.status).toBe(200);
        const details = timelineTurnSummaryDetailsResponseSchema.parse(
          await readJson(detailsResponse),
        );
        for (const row of details.rows) {
          expect(row).not.toMatchObject({ workKind: "form" });
          if (row.kind === "work" && "callId" in row) {
            detailCallIds.push(String(row.callId));
          }
        }
      }
      expect(detailCallIds).toEqual([
        "before-form",
        "while-waiting",
        "after-form",
      ]);
    });
  });

  it.each([
    { range: 4, description: "another turn's work" },
    { range: 5, description: "a standalone thread event" },
    { range: 6, description: "an interaction during another turn" },
  ])("rejects turn details for $description", async ({ range }) => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedThreadFixture(harness);
      const eventContext = {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-thread-1",
      };
      for (const [sequence, turnId] of [
        [1, "turn-1"],
        [3, "turn-2"],
      ] as const) {
        seedEvent(harness.deps, {
          ...eventContext,
          scope: turnScope(turnId),
          sequence,
          type: "turn/started",
          data: {},
        });
      }
      seedEvent(harness.deps, {
        ...eventContext,
        scope: turnScope("turn-1"),
        sequence: 2,
        type: "turn/completed",
        data: { status: "completed" },
      });
      seedEvent(harness.deps, {
        ...eventContext,
        scope: turnScope("turn-2"),
        sequence: 4,
        type: "item/completed",
        data: {
          item: {
            type: "toolCall",
            id: "other-tool",
            tool: "exec_command",
            status: "completed",
          },
        },
      });
      seedEvent(harness.deps, {
        ...eventContext,
        scope: threadScope(),
        sequence: 5,
        type: "system/error",
        data: { message: "Standalone error" },
      });
      seedEvent(harness.deps, {
        ...eventContext,
        scope: threadScope(),
        sequence: 6,
        type: "system/interaction/lifecycle",
        data: {
          interaction: {
            id: "other-question",
            status: "resolved",
            statusReason: null,
            origin: {
              kind: "plugin",
              pluginId: "ask-user-question",
              rendererId: "question",
            },
            payload: { kind: "plugin", title: "Another turn's question" },
            resolution: { kind: "plugin_submitted" },
          },
        },
      });
      const response = await harness.app.request(
        `/api/v1/threads/${thread.id}/timeline/turn-summary-details?turnId=turn-1&sourceSeqStart=${range}&sourceSeqEnd=${range}`,
      );
      expect(response.status).toBe(400);
      expect(await readJson(response)).toMatchObject({
        code: "invalid_request",
        message: `Timeline turn summary details range ${range}-${range} does not include turn turn-1`,
      });
    });
  });
});
