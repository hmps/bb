import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import {
  describeExecution,
  newSwitchRequestId,
  prepareSwitch,
  type SwitchCheck,
  type SwitchSdk,
  type SwitchTarget,
} from "./prepare";

const THREAD_POSITIONAL = [
  {
    name: "thread",
    description: "The thread to switch",
    required: true,
  },
] as const;

const TARGET_OPTIONS = {
  provider: {
    type: "string",
    description: "Destination provider id, such as claude-code or codex",
    required: true,
  },
  model: {
    type: "string",
    description: "Destination model id, as `bb provider models` lists it",
    required: true,
  },
  reasoning: {
    type: "string",
    description:
      "Destination reasoning level; omit to keep the current one when the model supports it",
  },
  json: {
    type: "boolean",
    description: "Emit machine-readable JSON",
  },
} as const;

function readTarget(options: {
  provider: string;
  model: string;
  reasoning?: string | undefined;
}): SwitchTarget {
  return {
    providerId: options.provider,
    model: options.model,
    ...(options.reasoning === undefined
      ? {}
      : { reasoningLevel: options.reasoning }),
  };
}

function formatCheck(check: SwitchCheck): string {
  const lines = [
    `From: ${describeExecution(check.source.providerId, check.source.model)}${check.source.available ? "" : " (not available now)"}`,
    `To:   ${describeExecution(check.destination.providerId, check.destination.model)}${check.destination.reasoningLevel ? ` · ${check.destination.reasoningLevel}` : ""}`,
    `Snapshot: ${check.snapshotSequence}`,
  ];
  if (check.blockers.length === 0) {
    lines.push("Ready to switch.");
  } else {
    lines.push("Blocked:");
    for (const blocker of check.blockers) {
      lines.push(`- ${blocker.code}: ${blocker.message}`);
    }
  }
  return lines.join("\n");
}

function failOnBlockers(check: SwitchCheck): void {
  const first = check.blockers[0];
  if (first === undefined) return;
  throw new PluginCliError(first.message, {
    code: "switch_blocked",
    hint: `Run bb thread-switch check for every blocker (${check.blockers.map((blocker) => blocker.code).join(", ")}).`,
  });
}

function signalOf(ctx: PluginCliContext): { signal?: AbortSignal } {
  return ctx.signal === undefined ? {} : { signal: ctx.signal };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function registerThreadSwitchCli(
  bb: Pick<BbPluginApi, "cli">,
  sdk: SwitchSdk,
): void {
  bb.cli.register(
    defineCli({
      name: "thread-switch",
      summary: "Switch a thread to another provider and model",
      description:
        "The thread keeps its id, workspace, history and permission mode. Its next message starts a fresh session on the new provider, with a summary of the thread prepared on this bb server.",
      commands: {
        check: cliCommand({
          summary: "Show whether the thread can switch now",
          positionals: THREAD_POSITIONAL,
          options: TARGET_OPTIONS,
          async run(input, ctx) {
            const check = await sdk.threads.experimental_checkProviderSwitch({
              threadId: input.positionals.thread,
              ...readTarget(input.options),
              ...signalOf(ctx),
            });
            return {
              exitCode: check.blockers.length === 0 ? 0 : 1,
              stdout: input.options.json
                ? JSON.stringify(check)
                : formatCheck(check),
            };
          },
        }),
        preview: cliCommand({
          summary: "Print the handoff summary the new provider would get",
          description:
            "Changes nothing. Edit the text and pass it to apply with --handoff-stdin and the printed --snapshot.",
          positionals: THREAD_POSITIONAL,
          options: TARGET_OPTIONS,
          async run(input, ctx) {
            const prepared = await prepareSwitch(sdk, {
              threadId: input.positionals.thread,
              target: readTarget(input.options),
              ...signalOf(ctx),
            });
            if (input.options.json) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  check: prepared.check,
                  handoff: prepared.handoff,
                  stats: prepared.stats,
                  budgetChars: prepared.budgetChars,
                  contextKnown: prepared.contextKnown,
                }),
              };
            }
            return {
              exitCode: 0,
              stdout: [
                formatCheck(prepared.check),
                `Handoff: ${prepared.stats.chars} of ${prepared.budgetChars} chars from ${prepared.stats.messagesRead} messages${prepared.contextKnown ? "" : " (unknown destination context window, conservative budget)"}${prepared.stats.redactions > 0 ? `, ${prepared.stats.redactions} secrets redacted` : ""}.`,
                "",
                prepared.handoff,
              ].join("\n"),
            };
          },
        }),
        apply: cliCommand({
          summary: "Switch the thread now",
          description:
            "Without --handoff it prepares the summary the same way preview does. A retry with the same --request-id never switches twice and reports the switch it already made.",
          positionals: THREAD_POSITIONAL,
          options: {
            ...TARGET_OPTIONS,
            handoff: {
              type: "string",
              stdin: true,
              description:
                "Edited handoff text from preview; requires --snapshot",
            },
            snapshot: {
              type: "integer",
              min: 0,
              max: Number.MAX_SAFE_INTEGER,
              description:
                "Switch only if the thread is still at this snapshot sequence; required with --handoff",
            },
            "request-id": {
              type: "string",
              description: "Idempotency key; reuse it to retry one switch",
            },
          },
          async run(input, ctx) {
            const threadId = input.positionals.thread;
            const target = readTarget(input.options);
            const retryRequestId = input.options["request-id"];
            const requestId = retryRequestId ?? newSwitchRequestId();
            const givenSnapshot = input.options.snapshot;
            let handoff: string;
            let snapshot: number;
            if (input.options.handoff !== undefined) {
              if (givenSnapshot === undefined) {
                throw new PluginCliError("--handoff needs --snapshot", {
                  code: "missing_required",
                  hint: "Use the snapshot sequence that preview printed for this handoff.",
                });
              }
              handoff = input.options.handoff;
              snapshot = givenSnapshot;
            } else {
              const prepared = await prepareSwitch(sdk, {
                threadId,
                target,
                ...signalOf(ctx),
              });
              if (retryRequestId === undefined) failOnBlockers(prepared.check);
              handoff = prepared.handoff;
              snapshot = givenSnapshot ?? prepared.check.snapshotSequence;
            }
            let result;
            try {
              result = await sdk.threads.experimental_switchProvider({
                threadId,
                ...target,
                requestId,
                expectedSnapshotSequence: snapshot,
                handoff,
                ...signalOf(ctx),
              });
            } catch (error) {
              throw new PluginCliError(`Switch failed: ${errorText(error)}`, {
                code: "switch_failed",
                hint: `The thread is unchanged unless a retry with --request-id ${requestId} reports it applied.`,
              });
            }
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : `${result.alreadyApplied ? "Already switched" : "Switched"} ${threadId} from ${describeExecution(result.fromProviderId, result.fromModel)} to ${describeExecution(result.toProviderId, result.toModel)}. The next message starts a new session.`,
            };
          },
        }),
      },
    }),
  );
}

export default function threadSwitchPlugin(bb: BbPluginApi): void {
  registerThreadSwitchCli(bb, bb.sdk);
}
