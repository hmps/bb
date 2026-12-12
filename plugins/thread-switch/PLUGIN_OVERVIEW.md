Switch a thread to another provider and model in place.

## What you get

- **Switch provider…** in every thread menu. Pick the provider and model with bb's model picker, read and edit the handoff summary, and switch.
- The thread keeps its id, workspace, history and permission mode. The next message starts a fresh session on the new provider, also when you switch back.
- A summary prepared on your bb server from the stored history: the original goal, your constraints and corrections, decisions, progress, outstanding work, and the latest messages word for word. Nothing goes to an outside service.
- `bb thread-switch check|preview|apply` for the same switch from the CLI.

## How it works

1. Open the thread menu and choose **Switch provider…**.
2. Pick the destination and choose **Prepare summary**.
3. Edit the summary if you like, then choose **Switch**.

A running turn, a pending question, or a queued message blocks the switch. If the thread changes while you read the summary, bb asks you to prepare it again and changes nothing.
