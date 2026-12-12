import { describe, expect, it } from "vitest";
import { buildHandoff, redactSecrets, type HandoffMessage } from "./handoff";

function user(seq: number, text: string): HandoffMessage {
  return { seq, role: "user", fromUser: true, text };
}

function agent(seq: number, text: string): HandoffMessage {
  return { seq, role: "assistant", fromUser: false, text };
}

describe("buildHandoff", () => {
  it("keeps a very long thread within the budget and leads with the goal", () => {
    const messages: HandoffMessage[] = [
      user(1, "Build a CSV importer for the billing service."),
    ];
    for (let seq = 2; seq <= 600; seq += 1) {
      const text = `Message ${seq}: ${"lorem ipsum dolor ".repeat(200)}`;
      messages.push(seq % 2 === 0 ? agent(seq, text) : user(seq, text));
    }

    const built = buildHandoff({
      threadId: "thr_long",
      threadTitle: "CSV importer",
      messages,
      budgetChars: 20_000,
    });

    expect(built.text.length).toBeLessThanOrEqual(20_000);
    expect(built.stats.chars).toBe(built.text.length);
    expect(built.stats.messagesRead).toBe(600);
    expect(built.text).toContain("Thread: thr_long — CSV importer");
    expect(built.text).toContain(
      "## Original goal [#1]\nBuild a CSV importer for the billing service.",
    );
    expect(built.text).toContain("## Recent messages (verbatim)");
    expect(built.text).toContain("### [#600] Agent");
    expect(built.text).toContain("## Earlier messages");
    expect(built.text).toContain("older messages are not listed");
    expect(built.stats.verbatimMessages).toBeGreaterThan(0);
    expect(built.stats.verbatimMessages).toBeLessThan(600);
  });

  it("extracts constraints, decisions, progress and outstanding work with references", () => {
    const built = buildHandoff({
      threadId: "thr_sections",
      threadTitle: null,
      messages: [
        user(3, "Add rate limiting to the public API."),
        agent(5, "I decided to use a token bucket per API key."),
        user(7, "Never push to main directly, open a branch instead."),
        agent(9, "I implemented the limiter in the gateway middleware."),
        agent(11, "Still need to add tests for the burst window."),
      ],
      budgetChars: 20_000,
    });

    expect(built.text).toContain(
      "## User constraints and corrections\n- [#7] Never push to main directly, open a branch instead.",
    );
    expect(built.text).toContain(
      "## Decisions\n- [#5] I decided to use a token bucket per API key.",
    );
    expect(built.text).toContain(
      "## Progress\n- [#9] I implemented the limiter in the gateway middleware.",
    );
    expect(built.text).toContain(
      "## Outstanding work\n- [#11] Still need to add tests for the burst window.",
    );
    expect(built.text).not.toContain("## Earlier messages");
  });

  it("keeps imperative user constraints and stated plans", () => {
    const built = buildHandoff({
      threadId: "thr_imperative",
      threadTitle: null,
      messages: [
        user(1, "Add a CSV export button to the report page."),
        agent(3, "I plan a new export-csv module next to the PDF exporter."),
        user(5, "Use semicolons as the separator for Swedish Excel."),
        agent(7, "Changed the separator to a semicolon."),
        user(9, "Add the tooltip. Skip the docs for now."),
        user(11, "Users like the new button a lot."),
      ],
      budgetChars: 20_000,
    });

    expect(built.text).toContain(
      "## User constraints and corrections\n- [#5] Use semicolons as the separator for Swedish Excel.\n- [#9] Skip the docs for now.\n\n",
    );
    expect(built.text).toContain(
      "## Decisions\n- [#3] I plan a new export-csv module next to the PDF exporter.\n- [#7] Changed the separator to a semicolon.\n\n",
    );
  });

  it("uses the first message a person wrote as the goal, not a system notice", () => {
    const built = buildHandoff({
      threadId: "thr_notice",
      threadTitle: null,
      messages: [
        {
          seq: 2,
          role: "user",
          fromUser: false,
          text: "Background task finished.",
        },
        user(4, "Migrate the docs site to the new theme."),
      ],
      budgetChars: 10_000,
    });

    expect(built.text).toContain(
      "## Original goal [#4]\nMigrate the docs site to the new theme.",
    );
    expect(built.text).toContain("### [#2] Notice\nBackground task finished.");
  });

  it("drops reasoning blocks, redacts secrets and collapses long pasted output", () => {
    const log = Array.from(
      { length: 80 },
      (_, line) => `log line ${line}`,
    ).join("\n");
    const built = buildHandoff({
      threadId: "thr_secret",
      threadTitle: null,
      messages: [
        user(
          1,
          "Deploy with key sk-proj-abcdefghijklmnopqrstuvwx1234 and token=hunter2hunter2",
        ),
        agent(
          2,
          `<thinking>private chain of thought</thinking>Called the API with Bearer abcdefghijklmnopqrstuvwxyz.\n\`\`\`\n${log}\n\`\`\``,
        ),
      ],
      budgetChars: 10_000,
    });

    expect(built.text).not.toContain("sk-proj-abcdefghijklmnopqrstuvwx1234");
    expect(built.text).not.toContain("hunter2hunter2");
    expect(built.text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(built.text).not.toContain("private chain of thought");
    expect(built.text).not.toContain("log line 79");
    expect(built.text).toContain("Bearer [redacted]");
    expect(built.text).toContain("token=[redacted]");
    expect(built.text).toContain("[code block of 81 lines omitted]");
    expect(built.stats.redactions).toBe(3);
  });

  it("reports an empty history instead of inventing a goal", () => {
    const built = buildHandoff({
      threadId: "thr_empty",
      threadTitle: null,
      messages: [],
      budgetChars: 10_000,
    });

    expect(built.text).toContain("## Original goal\n(No user message found.)");
    expect(built.stats).toMatchObject({ messagesRead: 0, verbatimMessages: 0 });
  });
});

describe("redactSecrets", () => {
  it("leaves ordinary prose alone", () => {
    expect(
      redactSecrets("The author: Ada. Use the token bucket approach."),
    ).toEqual({
      text: "The author: Ada. Use the token bucket approach.",
      count: 0,
    });
  });

  it("redacts a GitHub token and a private key", () => {
    const result = redactSecrets(
      "ghp_abcdefghijklmnopqrstuvwxyz0123 and -----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----",
    );
    expect(result).toEqual({ text: "[redacted] and [redacted]", count: 2 });
  });
});
