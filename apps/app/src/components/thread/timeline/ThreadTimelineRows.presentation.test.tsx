// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginTimelineRendererProps } from "@get-bb/plugin-sdk";
import type { TimelineFormWorkRow } from "@bb/server-contract";
import {
  ECHO_RECEIPT_PRESENTATION,
  extensionRow,
  toolRow,
} from "@/test/fixtures/thread-timeline-rows";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
} from "@/lib/plugin-slots";
import { resetPluginLogoStoreForTest } from "@/lib/plugin-logos";
import { resetAllCrashedPluginSlotsForTest } from "../../plugin/PluginSlotMount";
import { ThreadProviderContext } from "../thread-provider-context";
import { ThreadTimelineRows } from "./ThreadTimelineRows";
import { makePluginRegistrationSet as registrationSet } from "@/test/fixtures/plugins";

const toMarkup = (ui: ReactElement) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );

function renderRows(
  ui: ReactElement,
  provider: { providerId: string | null; pluginId: string | null } = {
    providerId: "echo-agent",
    pluginId: "echo-provider",
  },
) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ThreadProviderContext.Provider value={provider}>
          {ui}
        </ThreadProviderContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetPluginSlotStoreForTest();
  resetPluginLogoStoreForTest();
  resetAllCrashedPluginSlotsForTest();
});

describe("presentation-driven timeline rows", () => {
  it("falls back to the per-kind glyph when the presentation names an unknown glyph", () => {
    const markup = toMarkup(
      <ThreadTimelineRows
        threadId="thr_main"
        threadRuntimeDisplayStatus="idle"
        timelineRows={[
          extensionRow({
            presentation: {
              ...ECHO_RECEIPT_PRESENTATION,
              icon: { glyph: "NotARealGlyph" },
              tint: { light: "url(javascript:1)", dark: "#fff" },
            },
          }),
        ]}
      />,
    );
    expect(markup).toContain('data-icon="Puzzle"');
    expect(markup).not.toContain("url(javascript");
  });
});

describe("plugin timeline renderers", () => {
  function ReceiptRenderer({
    row,
    payload,
    presentation,
    thread,
    Original,
  }: PluginTimelineRendererProps) {
    const receipt = payload as { prompt: string; itemCount: number };
    return (
      <div data-testid="receipt-renderer">
        <span>
          {row.kind} · {receipt.prompt} · {receipt.itemCount} items ·{" "}
          {presentation?.label.completed} · {thread.providerId}
        </span>
        <Original />
      </div>
    );
  }

  it("renders a plugin's own extension kind through its registered component, with Original", () => {
    setPluginSlotRegistrations(
      "echo-provider",
      registrationSet({
        timelineRenderers: [
          { kind: "echo-provider/receipt", component: ReceiptRenderer },
        ],
      }),
    );
    const row = extensionRow();
    renderRows(
      <ThreadTimelineRows
        threadId="thr_main"
        threadRuntimeDisplayStatus="idle"
        timelineRows={[row]}
        initialExpanded={new Set([row.id])}
      />,
    );
    const rendered = screen.getByTestId("receipt-renderer");
    expect(rendered.textContent).toContain(
      "echo-provider/receipt · hello world · 2 items · Wrote receipt · echo-agent",
    );
    expect(rendered.textContent).toContain("Echoed 2 items");
  });

  it("lets a provider plugin render its own providers' generic tool rows, and only those", () => {
    function ToolRenderer({ row }: PluginTimelineRendererProps) {
      return <div data-testid="tool-renderer">{row.toolName}</div>;
    }
    setPluginSlotRegistrations(
      "echo-provider",
      registrationSet({
        timelineRenderers: [{ kind: "tool", component: ToolRenderer }],
      }),
    );
    const row = toolRow({ id: "tool_stamp", toolName: "echo_stamp" });

    renderRows(
      <ThreadTimelineRows
        threadId="thr_main"
        threadRuntimeDisplayStatus="idle"
        timelineRows={[row]}
        initialExpanded={new Set([row.id])}
      />,
    );
    expect(screen.getByTestId("tool-renderer").textContent).toBe("echo_stamp");
    cleanup();

    renderRows(
      <ThreadTimelineRows
        threadId="thr_main"
        threadRuntimeDisplayStatus="idle"
        timelineRows={[row]}
        initialExpanded={new Set([row.id])}
      />,
      { providerId: "codex", pluginId: "provider-codex" },
    );
    expect(screen.queryByTestId("tool-renderer")).toBeNull();
  });

  it("hands a settled form to its plugin renderer only when the form left a payload", () => {
    function TraceRenderer({ payload }: PluginTimelineRendererProps) {
      return <div data-testid="trace-renderer">{JSON.stringify(payload)}</div>;
    }
    setPluginSlotRegistrations(
      "bb--decisions",
      registrationSet({
        timelineRenderers: [
          { kind: "bb--decisions/decisions", component: TraceRenderer },
        ],
      }),
    );
    const form = (
      id: string,
      title: string,
      payload: TimelineFormWorkRow["payload"],
    ): TimelineFormWorkRow => ({
      id,
      threadId: "thr_main",
      turnId: null,
      sourceSeqStart: 1,
      sourceSeqEnd: 1,
      startedAt: 1,
      createdAt: 1,
      kind: "work",
      workKind: "form",
      status: "completed",
      interactionId: `pint_${id}`,
      pluginId: "bb--decisions",
      rendererId: "decisions",
      title,
      lifecycle: "submitted",
      statusReason: null,
      presentation: {
        label: { pending: "Waiting for decisions", completed: title },
        icon: { glyph: "ListTodo" },
      },
      payload,
    });
    renderRows(
      <ThreadTimelineRows
        threadId="thr_main"
        threadRuntimeDisplayStatus="idle"
        timelineRows={[
          form("answered", "Decided: Pick a store → SQLite", { pick: 1 }),
          form("dismissed", "Not decided: Pick a store", null),
        ]}
        initialExpanded={new Set(["answered", "dismissed"])}
      />,
    );
    expect(
      screen.getAllByTestId("trace-renderer").map((node) => node.textContent),
    ).toEqual(['{"pick":1}']);
    expect(screen.getByText("Not decided: Pick a store")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Not decided: Pick a store/ }),
    ).toBeNull();
  });

  it("contains a crashing renderer to its row and shows the declarative base instead", () => {
    function Boom(): never {
      throw new Error("renderer exploded");
    }
    setPluginSlotRegistrations(
      "echo-provider",
      registrationSet({
        timelineRenderers: [{ kind: "echo-provider/receipt", component: Boom }],
      }),
    );
    const row = extensionRow();
    renderRows(
      <ThreadTimelineRows
        threadId="thr_main"
        threadRuntimeDisplayStatus="idle"
        timelineRows={[row]}
        initialExpanded={new Set([row.id])}
      />,
    );
    expect(screen.getByText("Wrote receipt")).toBeTruthy();
    expect(screen.getByText("Echoed", { exact: false })).toBeTruthy();
  });
});
