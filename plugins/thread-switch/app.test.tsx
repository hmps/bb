// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  experimental_makeActionContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginThreadActionTarget } from "@get-bb/plugin-sdk/app";
import { openThreadSwitch } from "./app";
import {
  evenRows,
  makeCheck,
  wireOutlineItem,
  wireRow,
} from "./src/fake-sdk.test-support";
import type { SwitchResult } from "./src/prepare";

const app = await loadPluginApp(() => import("./app"));
const Overlay = app.appOverlays[0]!.component;
const action = app.threadActions.find(
  (entry) => entry.id === "switch-provider",
)!;

afterEach(() => {
  cleanup();
});

class StaleError extends Error {
  readonly code = "stale_snapshot";
}

function mountSwitch(
  switchProvider: () => Promise<SwitchResult>,
  checkProviderSwitch: () => Promise<ReturnType<typeof makeCheck>> = async () =>
    makeCheck({ snapshotSequence: 12 }),
) {
  const rows = evenRows(6);
  const rendered = renderSlot(
    { component: Overlay },
    {},
    {
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            makeThreadResponse({
              id: threadId,
              providerId: "codex",
              title: "Importer",
            }),
          defaultExecutionOptions: async () => ({
            model: "gpt-5",
            providerId: "codex",
            providerSwitchSequence: 0,
            reasoningLevel: "medium",
            serviceTier: "default",
            permissionMode: "auto",
            source: "client/thread/start",
          }),
          experimental_checkProviderSwitch: checkProviderSwitch,
          conversationOutline: async () => ({
            items: rows.map(wireOutlineItem),
            maxSeq: 12,
          }),
          message: async ({ seq }) => {
            const index = rows.findIndex((row) => row.messageSeq === seq);
            const anchor = rows[index];
            if (anchor === undefined) throw new Error(`no message ${seq}`);
            return {
              message: wireRow(anchor),
              before: [],
              after: rows.slice(index + 1).map(wireRow),
            };
          },
          experimental_switchProvider: switchProvider,
        },
      },
    },
  );
  act(() => openThreadSwitch({ threadId: "thr_1", environmentId: "env_1" }));
  return rendered;
}

function switchCalls(rendered: ReturnType<typeof mountSwitch>) {
  return rendered.inspection.sdkCalls
    .filter((call) => call.method === "threads.experimental_switchProvider")
    .map((call) => call.args[0]);
}

async function pickAndPrepare(): Promise<HTMLTextAreaElement> {
  const picker = await screen.findByTestId("bb-provider-model-picker");
  expect(picker.dataset.routingKind).toBe("environment");
  expect(picker.dataset.routingId).toBe("env_1");
  expect(picker.dataset.providerChangeAllowed).toBe("true");
  const prepareButton = screen.getByRole("button", { name: "Prepare summary" });
  expect(prepareButton).toHaveProperty("disabled", true);

  fireEvent.change(screen.getByLabelText("Provider ID"), {
    target: { value: "claude-code" },
  });
  fireEvent.change(screen.getByLabelText("Model"), {
    target: { value: "claude-opus-4-8" },
  });
  fireEvent.click(screen.getByText("Apply execution selection"));
  fireEvent.click(screen.getByRole("button", { name: "Prepare summary" }));

  const textarea =
    await screen.findByLabelText<HTMLTextAreaElement>("Handoff summary");
  expect(textarea.value).toContain("## Original goal [#2]\nask 2");
  expect(screen.getByText(/Summary of 6 messages/u)).toBeTruthy();
  return textarea;
}

describe("switch provider dialog", () => {
  it("previews an editable summary and switches with the edited text", async () => {
    const rendered = mountSwitch(async () => ({
      operationId: "op_1",
      switchSequence: 13,
      fromProviderId: "codex",
      fromModel: "gpt-5",
      toProviderId: "claude-code",
      toModel: "claude-opus-4-8",
      reasoningLevel: "medium",
      alreadyApplied: false,
    }));
    const textarea = await pickAndPrepare();

    fireEvent.change(textarea, { target: { value: "Edited handoff" } });
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));

    await waitFor(() => expect(switchCalls(rendered)).toHaveLength(1));
    expect(switchCalls(rendered)[0]).toMatchObject({
      threadId: "thr_1",
      providerId: "claude-code",
      model: "claude-opus-4-8",
      reasoningLevel: "medium",
      expectedSnapshotSequence: 12,
      handoff: "Edited handoff",
    });
    await waitFor(() =>
      expect(screen.queryByLabelText("Handoff summary")).toBeNull(),
    );
  });

  it("keeps the preview after a stale snapshot and retries with the same request id", async () => {
    let attempts = 0;
    const rendered = mountSwitch(async () => {
      attempts += 1;
      throw new StaleError("Thread changed");
    });
    await pickAndPrepare();

    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await screen.findByText(
      "The thread changed after this summary was prepared. Prepare it again.",
    );
    expect(screen.getByLabelText("Handoff summary")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch" }));

    await waitFor(() => expect(attempts).toBe(2));
    const [first, second] = switchCalls(rendered);
    expect(first).toHaveProperty("requestId");
    expect(second).toHaveProperty(
      "requestId",
      Reflect.get(Object(first), "requestId"),
    );
  });
});

describe("switch provider dialog races", () => {
  it("drops a preparation for an old destination after the user picks a new one", async () => {
    let releaseFirst: (() => void) | undefined;
    let checks = 0;
    mountSwitch(
      async () => {
        throw new Error("not called");
      },
      async () => {
        checks += 1;
        if (checks === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return makeCheck({ snapshotSequence: 12 });
      },
    );
    await screen.findByTestId("bb-provider-model-picker");
    fireEvent.change(screen.getByLabelText("Provider ID"), {
      target: { value: "claude-code" },
    });
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "claude-opus-4-8" },
    });
    fireEvent.click(screen.getByText("Apply execution selection"));
    fireEvent.click(screen.getByRole("button", { name: "Prepare summary" }));
    await screen.findByText("Checking the switch…");

    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "claude-sonnet-4-8" },
    });
    fireEvent.click(screen.getByText("Apply execution selection"));
    expect(screen.queryByText("Checking the switch…")).toBeNull();

    await act(async () => {
      releaseFirst?.();
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByLabelText("Handoff summary")).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>("Model").value).toBe(
      "claude-sonnet-4-8",
    );
  });

  it("locks the destination while the switch applies", async () => {
    let finish: ((result: SwitchResult) => void) | undefined;
    mountSwitch(
      () =>
        new Promise<SwitchResult>((resolve) => {
          finish = resolve;
        }),
    );
    await pickAndPrepare();
    const picker = screen.getByTestId("bb-provider-model-picker");
    expect(picker.dataset.disabled).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Switch" }));
    await waitFor(() => expect(picker.dataset.disabled).toBe("true"));
    await act(async () => {
      finish?.({
        operationId: "op_1",
        switchSequence: 13,
        fromProviderId: "codex",
        fromModel: "gpt-5",
        toProviderId: "claude-code",
        toModel: "claude-opus-4-8",
        reasoningLevel: "medium",
        alreadyApplied: false,
      });
      await Promise.resolve();
    });
  });
});

describe("the thread menu entry", () => {
  function item(thread: Partial<PluginThreadActionTarget>) {
    return action.item({
      ...experimental_makeActionContext(),
      thread: {
        id: "thr_1",
        archivedAt: null,
        status: "idle",
        environment: null,
        ...thread,
      },
    } as unknown as Parameters<typeof action.item>[0]);
  }

  it("hides on archived threads and waits while a turn runs", () => {
    expect(item({ archivedAt: 5 })).toBeNull();
    expect(item({ status: "active" })).toMatchObject({
      disabled: true,
      detail: "Wait until the thread is idle",
    });
    expect(item({})).toMatchObject({
      label: "Switch provider…",
      disabled: false,
    });
  });
});
