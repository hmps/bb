import { Markdown } from "@get-bb/plugin-sdk/app";
import type { PluginTimelineRendererProps } from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { Decision, DecisionAnswer } from "./contracts.js";
import { decisionTraceSchema } from "./trace.js";

export function DecisionTraceBody({
  payload,
  Original,
}: PluginTimelineRendererProps) {
  const parsed = decisionTraceSchema.safeParse(payload);
  if (!parsed.success) return <Original />;
  const { request, response } = parsed.data;
  return (
    <div className="flex flex-col gap-4 py-1">
      {request.decisions.map((decision, index) => {
        const answer = response.answers[index];
        return answer === undefined ? null : (
          <DecisionTraceEntry
            key={`${index}:${decision.question}`}
            decision={decision}
            answer={answer}
            number={request.decisions.length > 1 ? index + 1 : null}
          />
        );
      })}
    </div>
  );
}

function DecisionTraceEntry({
  decision,
  answer,
  number,
}: {
  decision: Decision;
  answer: DecisionAnswer;
  number: number | null;
}) {
  const pickedOption = "option" in answer ? answer.option : null;
  return (
    <section className="flex flex-col gap-2">
      <h4 className="text-sm text-foreground">
        {number === null ? null : (
          <span className="text-muted-foreground">{number}. </span>
        )}
        {decision.question}
      </h4>
      <Markdown
        content={decision.context}
        className="text-sm text-muted-foreground"
      />
      <ul aria-label="Options" className="flex flex-col gap-1 text-sm">
        {decision.options.map((option, optionIndex) => {
          const isPicked = pickedOption === optionIndex;
          return (
            <li
              key={option.label}
              aria-current={isPicked ? "true" : undefined}
              className={cn(
                "flex min-w-0 items-baseline gap-2 rounded-md px-2 py-1",
                isPicked ? "bg-timeline-accent/15" : undefined,
              )}
            >
              <span className="flex w-3.5 shrink-0 justify-center self-center">
                {isPicked ? (
                  <Icon
                    name="Check"
                    className="size-3.5 text-timeline-accent"
                    aria-hidden
                  />
                ) : null}
              </span>
              <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
                {isPicked ? <span className="sr-only">Picked: </span> : null}
                <span
                  className={
                    isPicked ? "text-foreground" : "text-muted-foreground"
                  }
                >
                  {option.label}
                </span>
                <span className="min-w-0 text-muted-foreground">
                  {option.does}
                </span>
              </span>
              {decision.suggested === optionIndex ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  Recommended
                </span>
              ) : null}
            </li>
          );
        })}
        {"text" in answer ? (
          <li
            aria-current="true"
            className="flex min-w-0 items-baseline gap-2 rounded-md bg-timeline-accent/15 px-2 py-1"
          >
            <span className="flex w-3.5 shrink-0 justify-center self-center">
              <Icon
                name="Check"
                className="size-3.5 text-timeline-accent"
                aria-hidden
              />
            </span>
            <span className="min-w-0 flex-1 whitespace-pre-wrap text-foreground">
              <span className="sr-only">Picked: </span>
              <span className="text-muted-foreground">Your answer: </span>
              {answer.text}
            </span>
          </li>
        ) : null}
      </ul>
    </section>
  );
}
