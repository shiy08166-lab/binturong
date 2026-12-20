import { msg, T } from "gt-react";
import { useState } from "react";

import type { HqMessageSetting, HqQuestionSetting } from "@t3tools/contracts";

import { m } from "../../i18n/messages";
import { hqQuestionClosesLabel, hqQuestionOptionLabels, hqQuestionState } from "../../hq/question";
import { Button } from "../ui/button";

/**
 * A structured question in the room log: the choices opened by a seat or the host, the
 * user's pick once one was made, and the deadline that closes it. Single-choice cards
 * answer on the first click; multi-choice cards collect picks until Submit.
 */
export function HqQuestionCard(props: {
  readonly row: HqMessageSetting;
  readonly question: HqQuestionSetting;
  readonly answer: HqMessageSetting | undefined;
  readonly now: number;
  readonly onAnswer: ((row: HqMessageSetting, optionIds: readonly string[]) => void) | undefined;
}) {
  const { row, question, answer, now, onAnswer } = props;
  const [picked, setPicked] = useState<readonly string[]>([]);
  const state = hqQuestionState(question, answer, now);
  const answeredIds = answer?.questionAnswer?.optionIds ?? [];
  const answeredLabels = hqQuestionOptionLabels(question, answeredIds);
  const answerable = state === "open" && onAnswer !== undefined;
  const toggle = (optionId: string) =>
    setPicked((current) =>
      current.includes(optionId)
        ? current.filter((candidate) => candidate !== optionId)
        : [...current, optionId],
    );
  const submit = () => {
    if (picked.length === 0 || onAnswer === undefined) return;
    onAnswer(row, picked);
    setPicked([]);
  };
  return (
    <div
      className="bg-muted text-foreground rounded-xl border px-3 py-2 text-sm"
      data-hq-question-card={row.id}
      data-hq-question-state={state}
      data-hq-question-multi={question.multiSelect ? "true" : undefined}
    >
      <div className="whitespace-pre-wrap break-words">{row.body}</div>
      <div className="mt-1.5 flex flex-wrap gap-1" data-hq-question-options>
        {question.options.map((option) => {
          const chosen = answeredIds.includes(option.id) || picked.includes(option.id);
          return (
            <Button
              key={option.id}
              type="button"
              size="compact"
              variant={chosen ? "secondary" : "outline"}
              disabled={!answerable}
              aria-pressed={
                question.multiSelect && answerable ? picked.includes(option.id) : undefined
              }
              data-hq-question-option={option.id}
              data-hq-question-chosen={chosen ? "true" : undefined}
              onClick={() => {
                if (!answerable) return;
                if (question.multiSelect) toggle(option.id);
                else onAnswer?.(row, [option.id]);
              }}
            >
              {option.label}
            </Button>
          );
        })}
      </div>
      <div className="text-muted-foreground mt-1.5 flex items-center gap-2 text-2xs">
        {state === "answered" ? (
          <span data-hq-question-answered={answeredIds.join(",")}>
            {m(msg("Answered: {choices}"), { choices: answeredLabels.join(", ") })}
          </span>
        ) : state === "closed" ? (
          <span data-hq-question-closed>
            <T>Closed</T>
          </span>
        ) : (
          <span data-hq-question-deadline>{hqQuestionClosesLabel(question.deadline, now)}</span>
        )}
        {answerable && question.multiSelect ? (
          <Button
            type="button"
            size="compact"
            variant="default"
            disabled={picked.length === 0}
            onClick={submit}
            data-hq-question-submit
          >
            <T>Submit</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}
