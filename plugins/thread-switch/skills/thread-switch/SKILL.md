---
name: thread-switch
description: "Switch a bb thread to another provider and model in place: same thread id, workspace, history and permission mode, with a fresh provider session and a handoff summary."
---

# Thread switch

Use this plugin when the user wants a thread to continue on another provider
or model, for example from Codex to Claude Code, without a new thread.

The thread keeps its id, workspace, visible history and permission mode. bb
releases the old provider session. The next message starts a **new** session on
the destination, also when the thread switches back to a provider it used
before. That first turn receives a handoff summary once, as agent-only context.

```sh
bb thread-switch check   <thread> --provider <id> --model <model> [--reasoning <level>] [--json]
bb thread-switch preview <thread> --provider <id> --model <model> [--reasoning <level>] [--json]
bb thread-switch apply   <thread> --provider <id> --model <model> [--reasoning <level>]
                         [--handoff-stdin] [--snapshot <seq>] [--request-id <id>] [--json]
```

- `check` lists blockers and exits 1 when there is one.
- `preview` changes nothing. It prints the handoff and the snapshot sequence.
- `apply` switches. Without `--handoff` it prepares the summary like `preview`.
  To send an edited summary, pass it with `--handoff-stdin` and the
  `--snapshot` that `preview --json` returned. `--snapshot` alone makes
  `apply` refuse to switch when the thread moved past that sequence.
- A retry with the same `--request-id` never switches twice. It prints
  `Already switched` when the first attempt applied.

## Rules

- The thread must be idle or failed. A running turn, a pending question or
  approval, or a queued message blocks the switch. Wait, answer, or remove the
  queued message first.
- The destination must be available on the thread's machine and must support
  the thread's current permission mode.
- If the thread changes after `preview`, `apply` fails with `stale_snapshot`
  and changes nothing. Prepare the summary again.
- Retry, edit and fork of turns from before the switch are refused, because
  those turns ran in another provider session. Send a new message instead.

## The handoff summary

The plugin builds the summary on the bb server from the history bb stores, so
it works when the old provider is gone. It sends nothing to a model or another
service. It contains the original goal, user constraints and corrections,
decisions, progress, outstanding work, an index of earlier messages, and the
most recent messages verbatim. Each item names its source as `[#seq]`.

- The budget is about a tenth of the destination's context window: 8,000 to
  60,000 characters. An unknown destination gets a conservative budget.
- Only messages after the latest context clear are read.
- It holds only the text in the conversation: no reasoning, no tool output.
  Long code blocks are collapsed. Well-known secret shapes are redacted.

The new agent reads detail with `bb thread log <thread> --message <seq>
--context 5` or `bb thread log <thread> --all`.

## In the app

Open the thread menu and choose **Switch provider…**. Pick the provider and
model, choose **Prepare summary**, edit the summary if necessary, and choose
**Switch**. The thread timeline shows a "Provider switch" marker.
