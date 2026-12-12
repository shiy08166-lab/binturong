import { Send, Zap } from "lucide-react";
import { msg } from "gt-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { m } from "../../i18n/messages";

import { mentionQuery, mentionSuggestions, parseMentions } from "../../hq/chat";
import type { HqAgent } from "../../hq/registry";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { HqAgentAvatar } from "./HqAvatar";

const MAX_HEIGHT_PX = 144;

/** Options the composer attaches to a submit: only the dispatch button sets anything. */
export interface HqComposerSubmitOptions {
  readonly dispatch?: boolean;
}

export function HqComposer(props: {
  readonly agents: readonly HqAgent[];
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly onSubmit: (
    text: string,
    mentions: readonly string[],
    options?: HqComposerSubmitOptions,
  ) => void | Promise<void>;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly placeholder: string | undefined;
  readonly sendLabel: string;
  /** Defined in group rooms only: renders the explicit dispatch trigger button. */
  readonly dispatchLabel: string | undefined;
  readonly submitError: string | undefined;
  readonly "aria-label": string | undefined;
}) {
  const {
    agents,
    value,
    onChange,
    onSubmit,
    busy,
    disabled,
    placeholder,
    sendLabel,
    dispatchLabel,
    submitError,
  } = props;
  const textareaLabel = props["aria-label"];
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [caret, setCaret] = useState(0);
  const [popupOpen, setPopupOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(0);

  const query = popupOpen ? mentionQuery(value, caret) : null;
  const suggestions = query === null ? [] : mentionSuggestions(agents, query.query);
  const popupVisible = query !== null && suggestions.length > 0;
  const activeIndex = suggestions[highlighted] === undefined ? 0 : highlighted;

  // Keep the textarea node's height in step with its content after every value change,
  // including programmatic ones (task pick, mention insert, clear after send).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the textarea DOM node's height in step with its content, which no event reports for programmatic changes
  useEffect(() => {
    const element = textareaRef.current;
    if (element === null) return;
    if (value.length === 0) {
      element.style.height = "";
      return;
    }
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT_PX)}px`;
  }, [value]);

  const pick = (agent: HqAgent) => {
    if (query === null) return;
    const before = value.slice(0, query.startIndex);
    const after = value.slice(caret);
    const insertion = `@${agent.shortName} `;
    const nextCaret = (before + insertion).length;
    onChange(`${before}${insertion}${after}`);
    setPopupOpen(false);
    setHighlighted(0);
    textareaRef.current?.focus();
    requestAnimationFrame(() => textareaRef.current?.setSelectionRange(nextCaret, nextCaret));
  };

  const submit = (options?: HqComposerSubmitOptions) => {
    const text = value.trim();
    if (text.length === 0 || busy || disabled) return;
    const mentions = parseMentions(text, agents);
    const result = onSubmit(text, mentions, options);
    setPopupOpen(false);
    if (result instanceof Promise) void result.catch(() => undefined);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape" && popupVisible) {
      event.preventDefault();
      setPopupOpen(false);
      return;
    }
    if (popupVisible && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      setHighlighted((current) =>
        event.key === "ArrowDown"
          ? Math.min(current + 1, suggestions.length - 1)
          : Math.max(current - 1, 0),
      );
      return;
    }
    const confirm = event.key === "Tab" || (event.key === "Enter" && !event.shiftKey);
    if (popupVisible && confirm && suggestions[activeIndex] !== undefined) {
      event.preventDefault();
      pick(suggestions[activeIndex]!);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div className="relative flex flex-col gap-1.5">
      {submitError ? (
        <p className="text-destructive px-1 text-xs" role="alert" data-hq-send-error>
          {submitError}
        </p>
      ) : null}
      <div className="relative flex items-end gap-2">
        {popupVisible ? (
          <ul
            className="bg-popover text-popover-foreground absolute bottom-full left-0 z-20 mb-2 max-h-56 w-64 overflow-y-auto rounded-lg border shadow-md"
            role="listbox"
            aria-label={m(msg("Mention a contact"))}
            data-hq-mention-popup
          >
            {suggestions.map((agent, index) => (
              <li key={agent.key}>
                <button
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={cn(
                    "flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs hover:bg-muted",
                    index === activeIndex && "bg-muted",
                  )}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(agent)}
                >
                  <HqAgentAvatar agent={agent} className="size-5" online={undefined} />
                  <span className="truncate font-medium">{agent.name}</span>
                  <span className="text-muted-foreground ml-auto truncate text-xs">
                    {agent.model}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <Textarea
          ref={textareaRef}
          rows={1}
          value={value}
          onChange={(event) => {
            onChange(event.currentTarget.value);
            setCaret(event.currentTarget.selectionStart);
            setHighlighted(0);
            setPopupOpen(true);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={handleKeyDown}
          onBlur={() => setPopupOpen(false)}
          onFocus={() => setPopupOpen(true)}
          {...(placeholder === undefined ? {} : { placeholder })}
          {...(textareaLabel === undefined ? {} : { "aria-label": textareaLabel })}
          disabled={disabled}
          className="max-h-36 min-h-10 flex-1 resize-none"
          data-hq-composer
        />
        <Button
          type="button"
          size="icon"
          className="shrink-0"
          onClick={() => submit()}
          disabled={disabled || busy || value.trim().length === 0}
          aria-label={sendLabel}
          data-hq-send
        >
          <Send />
        </Button>
        {dispatchLabel !== undefined ? (
          <Button
            type="button"
            size="icon"
            variant="outline"
            className="shrink-0"
            onClick={() => submit({ dispatch: true })}
            disabled={disabled || busy || value.trim().length === 0}
            aria-label={dispatchLabel}
            title={dispatchLabel}
            data-hq-dispatch
          >
            <Zap />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
