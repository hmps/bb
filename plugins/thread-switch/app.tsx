import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import {
  definePluginApp,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_THREAD_ACTION_GROUPS as GROUPS,
  useSdk,
  type ExperimentalProviderModelPickerValue,
} from "@get-bb/plugin-sdk/app";
import {
  describeExecution,
  newSwitchRequestId,
  prepareSwitch,
  type PreparedSwitch,
  type SwitchSdk,
} from "./src/prepare";

type Selection = ExperimentalProviderModelPickerValue;

interface Target {
  threadId: string;
  environmentId: string | null;
}

const listeners = new Set<() => void>();
let target: Target | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getTarget(): Target | null {
  return target;
}

function setTarget(next: Target | null): void {
  target = next;
  for (const listener of listeners) listener();
}

export function openThreadSwitch(next: Target): void {
  setTarget(next);
}

function closeThreadSwitch(): void {
  setTarget(null);
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function errorCode(reason: unknown): string | null {
  if (typeof reason !== "object" || reason === null) return null;
  const code: unknown = Reflect.get(reason, "code");
  return typeof code === "string" ? code : null;
}

type Phase =
  | { kind: "loading" }
  | { kind: "pick"; current: Selection; selection: Selection }
  | {
      kind: "preparing";
      current: Selection;
      selection: Selection;
      read: number;
      total: number;
    }
  | {
      kind: "preview";
      current: Selection;
      selection: Selection;
      prepared: PreparedSwitch;
      handoff: string;
      requestId: string;
      applying: boolean;
    }
  | { kind: "failed"; message: string };

function ThreadSwitchOverlay() {
  const current = useSyncExternalStore(subscribe, getTarget, () => null);
  return (
    <Dialog
      open={current !== null}
      onOpenChange={(next) => {
        if (!next) closeThreadSwitch();
      }}
    >
      <DialogContent className="flex max-h-[85vh] flex-col gap-4 sm:max-w-3xl">
        {current === null ? null : (
          <ThreadSwitchDialog key={current.threadId} target={current} />
        )}
      </DialogContent>
    </Dialog>
  );
}

export function ThreadSwitchDialog({ target }: { target: Target }) {
  const sdk: SwitchSdk = useSdk();
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    void Promise.all([
      sdk.threads.get({ threadId: target.threadId, signal: abort.signal }),
      sdk.threads.defaultExecutionOptions({
        threadId: target.threadId,
        signal: abort.signal,
      }),
    ])
      .then(([thread, defaults]) => {
        if (abort.signal.aborted) return;
        if (defaults === null) {
          setPhase({
            kind: "failed",
            message: "bb cannot resolve this thread's current model.",
          });
          return;
        }
        const value: Selection = {
          providerId: thread.providerId,
          model: defaults.model,
          reasoningLevel: defaults.reasoningLevel,
        };
        setPhase({ kind: "pick", current: value, selection: value });
      })
      .catch((reason: unknown) => {
        if (!abort.signal.aborted) {
          setPhase({ kind: "failed", message: errorMessage(reason) });
        }
      });
    return () => {
      abort.abort();
      abortRef.current?.abort();
    };
  }, [sdk, target.threadId]);

  const prepare = (current: Selection, selection: Selection) => {
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    setError(null);
    setPhase({ kind: "preparing", current, selection, read: 0, total: 0 });
    prepareSwitch(sdk, {
      threadId: target.threadId,
      target: {
        providerId: selection.providerId,
        model: selection.model,
        reasoningLevel: selection.reasoningLevel,
      },
      signal: abort.signal,
      onProgress: (read, total) => {
        if (abort.signal.aborted) return;
        setPhase({ kind: "preparing", current, selection, read, total });
      },
    })
      .then((prepared) => {
        if (abort.signal.aborted) return;
        setPhase({
          kind: "preview",
          current,
          selection,
          prepared,
          handoff: prepared.handoff,
          requestId: newSwitchRequestId(),
          applying: false,
        });
      })
      .catch((reason: unknown) => {
        if (abort.signal.aborted) return;
        setError(errorMessage(reason));
        setPhase({ kind: "pick", current, selection });
      });
  };

  const apply = async (preview: Extract<Phase, { kind: "preview" }>) => {
    setError(null);
    setPhase({ ...preview, applying: true });
    try {
      const result = await sdk.threads.experimental_switchProvider({
        threadId: target.threadId,
        providerId: preview.selection.providerId,
        model: preview.selection.model,
        reasoningLevel: preview.selection.reasoningLevel,
        requestId: preview.requestId,
        expectedSnapshotSequence: preview.prepared.check.snapshotSequence,
        handoff: preview.handoff,
      });
      toast.success(
        `Switched to ${describeExecution(result.toProviderId, result.toModel)}`,
        { description: "The next message starts a new session." },
      );
      closeThreadSwitch();
    } catch (reason: unknown) {
      setError(
        errorCode(reason) === "stale_snapshot"
          ? "The thread changed after this summary was prepared. Prepare it again."
          : errorMessage(reason),
      );
      setPhase({ ...preview, applying: false });
    }
  };

  const routing =
    target.environmentId === null
      ? undefined
      : { kind: "environment" as const, environmentId: target.environmentId };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Switch provider</DialogTitle>
        <DialogDescription>
          The thread keeps its history, workspace and permissions. Its next
          message starts a new session on the provider you pick, with the
          summary below. Nothing changes until you switch.
        </DialogDescription>
      </DialogHeader>

      {phase.kind === "loading" ? (
        <p className="text-sm text-muted-foreground">Loading thread…</p>
      ) : null}

      {phase.kind === "failed" ? (
        <p role="alert" className="text-sm text-destructive">
          {phase.message}
        </p>
      ) : null}

      {phase.kind === "pick" ||
      phase.kind === "preparing" ||
      phase.kind === "preview" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">
            From{" "}
            {describeExecution(phase.current.providerId, phase.current.model)}{" "}
            to
          </span>
          <ProviderModelPicker
            value={phase.selection}
            onChange={(selection) => {
              abortRef.current?.abort();
              setError(null);
              setPhase({ kind: "pick", current: phase.current, selection });
            }}
            disabled={phase.kind === "preview" && phase.applying}
            allowProviderChange
            {...(routing === undefined ? {} : { routing })}
          />
        </div>
      ) : null}

      {phase.kind === "preparing" ? (
        <div className="flex flex-col gap-1 text-sm" aria-live="polite">
          <span>
            {phase.total === 0
              ? "Checking the switch…"
              : `Reading history: ${phase.read} of ${phase.total} messages`}
          </span>
          <Progress
            value={phase.total === 0 ? 0 : (phase.read / phase.total) * 100}
          />
        </div>
      ) : null}

      {phase.kind === "preview" ? (
        <PreviewBody
          preview={phase}
          onEdit={(handoff) => setPhase({ ...phase, handoff })}
        />
      ) : null}

      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      <DialogFooter>
        <Button variant="ghost" onClick={closeThreadSwitch}>
          Cancel
        </Button>
        {phase.kind === "pick" ? (
          <Button
            disabled={
              phase.selection.providerId === phase.current.providerId &&
              phase.selection.model === phase.current.model
            }
            onClick={() => prepare(phase.current, phase.selection)}
          >
            Prepare summary
          </Button>
        ) : null}
        {phase.kind === "preview" ? (
          <>
            <Button
              variant="outline"
              disabled={phase.applying}
              onClick={() => prepare(phase.current, phase.selection)}
            >
              Prepare again
            </Button>
            <Button
              disabled={
                phase.applying ||
                phase.prepared.check.blockers.length > 0 ||
                phase.handoff.length > phase.prepared.check.handoffMaxChars
              }
              onClick={() => void apply(phase)}
            >
              {phase.applying ? "Switching…" : "Switch"}
            </Button>
          </>
        ) : null}
      </DialogFooter>
    </>
  );
}

function PreviewBody({
  preview,
  onEdit,
}: {
  preview: Extract<Phase, { kind: "preview" }>;
  onEdit(handoff: string): void;
}) {
  const { prepared } = preview;
  const blockers = prepared.check.blockers;
  const over = preview.handoff.length > prepared.check.handoffMaxChars;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 text-sm">
      {blockers.length > 0 ? (
        <ul role="alert" className="list-disc pl-5 text-destructive">
          {blockers.map((blocker) => (
            <li key={blocker.code}>{blocker.message}</li>
          ))}
        </ul>
      ) : null}
      {prepared.check.source.available ? null : (
        <p className="text-muted-foreground">
          The current provider is not available. The summary comes from the
          thread history that bb stores.
        </p>
      )}
      <p className="text-muted-foreground">
        Summary of {prepared.stats.messagesRead} messages,{" "}
        {prepared.stats.verbatimMessages} recent ones verbatim.{" "}
        {preview.handoff.length.toLocaleString()} of{" "}
        {prepared.budgetChars.toLocaleString()} characters
        {prepared.contextKnown
          ? ""
          : " (unknown context window: conservative budget)"}
        .
        {prepared.stats.redactions > 0
          ? ` ${prepared.stats.redactions} secrets redacted.`
          : ""}{" "}
        You can edit it before you switch.
      </p>
      <Textarea
        aria-label="Handoff summary"
        className="min-h-64 flex-1 font-mono text-xs"
        value={preview.handoff}
        onChange={(event) => onEdit(event.target.value)}
      />
      {over ? (
        <p role="alert" className="text-destructive">
          The summary is longer than{" "}
          {prepared.check.handoffMaxChars.toLocaleString()} characters.
        </p>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({
    id: "thread-switch",
    component: ThreadSwitchOverlay,
  });
  app.slots.experimental_threadAction({
    id: "switch-provider",
    group: GROUPS.settings,
    title: "Switch provider",
    icon: "ArrowReloadHorizontal",
    item: ({ thread }) => {
      if (thread.archivedAt !== null) return null;
      const busy =
        thread.status === "starting" ||
        thread.status === "active" ||
        thread.status === "stopping";
      return {
        label: "Switch provider…",
        icon: "ArrowReloadHorizontal",
        disabled: busy,
        ...(busy ? { detail: "Wait until the thread is idle" } : {}),
        run: () => {
          const next = {
            threadId: thread.id,
            environmentId: thread.environment?.id ?? null,
          };
          window.setTimeout(() => openThreadSwitch(next), 0);
        },
      };
    },
  });
});
