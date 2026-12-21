import { z } from "zod";
import { answerLabel, composeDecisionAnswer } from "./answer.js";
import {
  interactionPayloadSchema,
  interactionResponseSchema,
  type InteractionPayload,
  type InteractionResponse,
} from "./contracts.js";

const MAX_TITLE_LENGTH = 160;
const MAX_DETAIL_LENGTH = 280;
const MAX_TITLE_ANSWER_LENGTH = 60;
const MAX_LABEL_LENGTH = 80;
const MAX_PAYLOAD_BYTES = 64 * 1024;

export const decisionTraceSchema = z.strictObject({
  request: interactionPayloadSchema,
  response: interactionResponseSchema,
});
export type DecisionTrace = z.infer<typeof decisionTraceSchema>;

function clamp(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  let cut = flat.slice(0, max - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

function clampLines(lines: readonly string[], max: number): string {
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    const separator = kept.length === 0 ? 0 : 1;
    const room = max - length - separator;
    if (room < 2) break;
    const clamped = clamp(line, room);
    kept.push(clamped);
    length += separator + clamped.length;
    if (clamped !== line.replace(/\s+/g, " ").trim()) break;
  }
  return kept.join("\n");
}

export function traceTitle(
  payload: InteractionPayload,
  response: InteractionResponse,
): string {
  const first = payload.decisions[0];
  const firstAnswer = response.answers[0];
  const label =
    first === undefined || firstAnswer === undefined
      ? null
      : answerLabel(first, firstAnswer);
  const more =
    payload.decisions.length > 1
      ? ` (+${payload.decisions.length - 1} more)`
      : "";
  const answer = ` → ${clamp(label ?? "", MAX_TITLE_ANSWER_LENGTH)}${more}`;
  const prefix = "Decided: ";
  const question = clamp(
    first?.question ?? payload.headline,
    MAX_TITLE_LENGTH - prefix.length - answer.length,
  );
  return `${prefix}${question}${answer}`;
}

function traceDetail(
  payload: InteractionPayload,
  response: InteractionResponse,
): string {
  return clampLines(
    composeDecisionAnswer(payload, response)
      .split("\n")
      .map((line) => `- ${line}`),
    MAX_DETAIL_LENGTH,
  );
}

export function closedLabel(payload: InteractionPayload): string {
  return clamp(`Not decided: ${payload.headline}`, MAX_LABEL_LENGTH);
}

export function describeAnswer(payload: InteractionPayload, value: unknown) {
  const parsed = interactionResponseSchema.safeParse(value);
  if (!parsed.success) return {};
  try {
    const trace: DecisionTrace = {
      request: {
        ...payload,
        decisions: payload.decisions.map((decision) => ({
          ...decision,
          links: [],
        })),
      },
      response: parsed.data,
    };
    const fits =
      new TextEncoder().encode(JSON.stringify(trace)).length <=
      MAX_PAYLOAD_BYTES;
    return {
      title: traceTitle(payload, parsed.data),
      detail: traceDetail(payload, parsed.data),
      ...(fits ? { payload: trace } : {}),
    };
  } catch {
    return {};
  }
}
