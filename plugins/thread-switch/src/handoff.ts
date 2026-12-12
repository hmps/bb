export interface HandoffMessage {
  seq: number;
  role: "user" | "assistant";
  fromUser: boolean;
  text: string;
}

export interface BuildHandoffArgs {
  threadId: string;
  threadTitle: string | null;
  messages: readonly HandoffMessage[];
  budgetChars: number;
}

export interface HandoffStats {
  messagesRead: number;
  verbatimMessages: number;
  indexedMessages: number;
  redactions: number;
  chars: number;
}

export interface BuiltHandoff {
  text: string;
  stats: HandoffStats;
}

const MIN_BUDGET_CHARS = 2_000;
const STRUCTURED_SHARE = 0.4;
const GOAL_MAX_CHARS = 2_000;
const BULLET_MAX_CHARS = 280;
const PREVIEW_MAX_CHARS = 120;
const VERBATIM_MESSAGE_MAX_CHARS = 8_000;
const FENCE_MAX_LINES = 40;
const SECTION_LIMITS = {
  constraints: 14,
  decisions: 10,
  progress: 10,
  outstanding: 10,
} as const;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|rk|pk)-(?:[A-Za-z0-9_-]{2,}-)?[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b((?:api[_-]?key|secret|token|password|passwd|pwd|auth|credential)s?["']?\s*[:=]\s*["']?)[^\s"',;]{8,}/gi,
];

const REASONING_BLOCK =
  /<(thinking|reasoning|antml:thinking)>[\s\S]*?(?:<\/\1>|$)/gi;

const CONSTRAINT_PATTERN =
  /\b(?:must|never|always|only|don'?t|do not|instead|actually|should(?:n'?t)?|make sure|avoid|keep|without|prefer|no longer|stop|wrong|not what|rather|correction|skip)\b|^(?:also )?use\b/i;
const DECISION_PATTERN =
  /\b(?:decid(?:e|ed)|decision|chose|choose|going with|we(?:'ll| will) use|i(?:'ll| will) use|agreed|approach|plan is|opt(?:ed)? for|settled on|i plan|plan to|changed (?:the |it )?\S+ to|switched to)\b/i;
const PROGRESS_PATTERN =
  /\b(?:done|implemented|added|fixed|created|updated|completed|passes|passed|merged|committed|pushed|verified|refactored|removed|renamed|wrote|built)\b/i;
const OUTSTANDING_PATTERN =
  /\b(?:todo|next(?: step)?s?|remaining|still need|pending|blocked|follow[- ]up|open question|not yet|fail(?:s|ing|ed)?|unresolved|left to)\b/i;

export function redactSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, (_match, prefix?: unknown) => {
      count += 1;
      return typeof prefix === "string" && prefix.length > 0
        ? `${prefix}[redacted]`
        : "[redacted]";
    });
  }
  return { text: result, count };
}

function collapseLongFences(text: string, maxLines: number): string {
  return text.replace(/```[^\n]*\n([\s\S]*?)(?:```|$)/g, (block, body) => {
    const lines = String(body).split("\n").length;
    return lines > maxLines ? `[code block of ${lines} lines omitted]` : block;
  });
}

function sanitize(text: string): { text: string; redactions: number } {
  const withoutReasoning = text.replace(REASONING_BLOCK, "");
  const redacted = redactSecrets(withoutReasoning);
  return { text: redacted.text.trim(), redactions: redacted.count };
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars).trimEnd()} … [${omitted} chars truncated]`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sentences(text: string): string[] {
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
  return prose
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => oneLine(sentence.replace(/^[-*>#\d.)\s]+/, "")))
    .filter((sentence) => sentence.length >= 12);
}

interface Bullet {
  seq: number;
  text: string;
}

function collect(
  messages: readonly HandoffMessage[],
  pattern: RegExp,
  limit: number,
): Bullet[] {
  const seen = new Set<string>();
  const found: Bullet[] = [];

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    for (const sentence of sentences(message.text)) {
      if (!pattern.test(sentence)) continue;
      const key = sentence.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({
        seq: message.seq,
        text: truncate(sentence, BULLET_MAX_CHARS),
      });
      if (found.length >= limit) return found.reverse();
    }
  }
  return found.reverse();
}

function bulletLines(bullets: readonly Bullet[]): string[] {
  return bullets.length === 0
    ? ["- (none found)"]
    : bullets.map((bullet) => `- [#${bullet.seq}] ${bullet.text}`);
}

function speaker(message: HandoffMessage): string {
  if (message.role === "assistant") return "Agent";
  return message.fromUser ? "User" : "Notice";
}

function fitLines(lines: readonly string[], budget: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > budget) break;
    kept.push(line);
    used += line.length + 1;
  }
  return kept;
}

export function buildHandoff(args: BuildHandoffArgs): BuiltHandoff {
  const budget = Math.max(MIN_BUDGET_CHARS, Math.floor(args.budgetChars));
  let redactions = 0;
  const messages = args.messages
    .filter((message) => message.text.trim().length > 0)
    .map((message) => {
      const clean = sanitize(message.text);
      redactions += clean.redactions;
      return { ...message, text: clean.text };
    })
    .filter((message) => message.text.length > 0);

  const userMessages = messages.filter(
    (message) => message.role === "user" && message.fromUser,
  );
  const goal = userMessages[0];
  const recentWindow = messages.slice(-12);

  const structured: string[] = [
    "# Thread handoff",
    `Thread: ${args.threadId}${args.threadTitle ? ` — ${oneLine(args.threadTitle)}` : ""}`,
    `Prepared locally from ${messages.length} visible messages. It quotes the conversation and can miss detail; [#seq] marks the source message.`,
    "",
    goal === undefined
      ? "## Original goal\n(No user message found.)"
      : `## Original goal [#${goal.seq}]\n${truncate(collapseLongFences(goal.text, 12), GOAL_MAX_CHARS)}`,
    "",
    "## User constraints and corrections",
    ...bulletLines(
      collect(userMessages, CONSTRAINT_PATTERN, SECTION_LIMITS.constraints),
    ),
    "",
    "## Decisions",
    ...bulletLines(
      collect(messages, DECISION_PATTERN, SECTION_LIMITS.decisions),
    ),
    "",
    "## Progress",
    ...bulletLines(
      collect(
        messages.filter((message) => message.role === "assistant"),
        PROGRESS_PATTERN,
        SECTION_LIMITS.progress,
      ),
    ),
    "",
    "## Outstanding work",
    ...bulletLines(
      collect(recentWindow, OUTSTANDING_PATTERN, SECTION_LIMITS.outstanding),
    ),
  ];
  const structuredText = fitLines(
    structured,
    Math.floor(budget * STRUCTURED_SHARE),
  ).join("\n");

  let remaining = budget - structuredText.length - 200;
  const verbatim: string[] = [];
  let oldestVerbatimIndex = messages.length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) continue;
    const body = truncate(
      collapseLongFences(message.text, FENCE_MAX_LINES),
      VERBATIM_MESSAGE_MAX_CHARS,
    );
    const block = `### [#${message.seq}] ${speaker(message)}\n${body}`;
    if (block.length + 2 > remaining) {
      if (verbatim.length === 0 && remaining > 400) {
        verbatim.unshift(truncate(block, remaining - 40));
        oldestVerbatimIndex = index;
      }
      break;
    }
    verbatim.unshift(block);
    remaining -= block.length + 2;
    oldestVerbatimIndex = index;
  }

  const earlier = messages.slice(0, oldestVerbatimIndex);
  const indexLines: string[] = [];
  for (let index = earlier.length - 1; index >= 0; index -= 1) {
    const message = earlier[index];
    if (message === undefined) continue;
    const line = `- [#${message.seq}] ${speaker(message)}: ${truncate(oneLine(collapseLongFences(message.text, 0)), PREVIEW_MAX_CHARS)}`;
    if (line.length + 1 > remaining - 120) break;
    indexLines.unshift(line);
    remaining -= line.length + 1;
  }
  const skipped = earlier.length - indexLines.length;

  const parts = [structuredText];
  if (earlier.length > 0) {
    parts.push(
      "",
      "## Earlier messages",
      ...(skipped > 0
        ? [
            `(${skipped} older messages are not listed; read them with bb thread log.)`,
          ]
        : []),
      ...indexLines,
    );
  }
  parts.push(
    "",
    "## Recent messages (verbatim)",
    ...verbatim.join("\n\n").split("\n"),
  );
  const text = truncate(parts.join("\n").trim(), budget - 40);
  return {
    text,
    stats: {
      messagesRead: messages.length,
      verbatimMessages: verbatim.length,
      indexedMessages: indexLines.length,
      redactions,
      chars: text.length,
    },
  };
}
