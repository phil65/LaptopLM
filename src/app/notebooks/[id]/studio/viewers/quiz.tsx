"use client";

import { Check, Lightbulb, RotateCcw, X } from "lucide-react";
import { useEffect, useId, useReducer, useRef } from "react";

import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import type { StudioOutputView } from "@/lib/studio-outputs/queries";
import {
  quizContent,
  type QuizContent,
  type QuizQuestion,
  type StudyCitation,
} from "@/lib/studio-outputs/study-content";
import { cn } from "@/lib/utils";

import { SourceRefs } from "./source-refs";
import { initialQuiz, quizReducer, quizScore, type QuizState } from "./study-state";

// A quiz (task 5.3): one question at a time; an answer is final and shows at once whether
// it was right, with the explanations and the sources; a hint on request; the score at
// the end, and a retry. The content is model output: checked against its schema, its
// texts rendered through <Markdown> without links or images (question, hint,
// explanations: a model that read an injected source could write one carrying what it
// read elsewhere, security review OUTPUT-1) or as plain text
// (the options, inside their buttons).

const LETTERS = ["A", "B", "C", "D"];

export default function QuizViewer({ output }: { output: StudioOutputView }) {
  const parsed = quizContent.safeParse(output.content);
  if (!parsed.success) {
    return (
      <p className="text-sm text-muted-foreground">This quiz can&apos;t be shown.</p>
    );
  }
  // A new quiz (another output, or the same one regenerated) starts over.
  return <Quiz key={`${output.id}:${String(output.updatedAt)}`} content={parsed.data} />;
}

function correctOption(question: QuizQuestion): number {
  return question.options.findIndex((option) => option.correct);
}

export function Quiz({ content }: { content: QuizContent }) {
  const { questions } = content;
  const [state, dispatch] = useReducer(quizReducer, questions.length, initialQuiz);
  const citations = new Map(content.citations.map((citation) => [citation.n, citation]));
  // Focus follows a step the user took (next, retry), not the first render: the next
  // question, or the score, takes it as it mounts.
  const moved = useRef(false);
  const focusTarget = (node: HTMLDivElement | null) => {
    if (!node || !moved.current) return;
    moved.current = false;
    node.focus();
  };

  function step(action: "next" | "retry") {
    moved.current = true;
    dispatch({ type: action });
  }

  if (state.done) {
    const score = quizScore(state, questions.map(correctOption));
    return (
      <div className="flex flex-col items-center gap-4 py-6 text-center">
        <div
          ref={focusTarget}
          tabIndex={-1}
          className="flex flex-col gap-1 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <p className="text-sm text-muted-foreground">Your score</p>
          <p className="text-4xl font-semibold tabular-nums">
            {score} / {questions.length}
          </p>
          <p className="text-sm">{verdict(score, questions.length)}</p>
        </div>
        <Button onClick={() => step("retry")}>
          <RotateCcw aria-hidden />
          Retry
        </Button>
      </div>
    );
  }

  const question = questions[state.index]!;
  return (
    <QuestionView
      key={state.index}
      question={question}
      state={state}
      citations={question.citations.flatMap((n) => citations.get(n) ?? [])}
      focusTarget={focusTarget}
      onChoose={(option) =>
        dispatch({ type: "choose", option, options: question.options.length })
      }
      onHint={() => dispatch({ type: "hint" })}
      onNext={() => step("next")}
    />
  );
}

function verdict(score: number, total: number): string {
  if (score === total) return "All right. Well done!";
  if (score >= total * 0.7) return "Good work.";
  if (score >= total * 0.4) return "Not bad: a retry will show what stuck.";
  return "Worth another look at the sources.";
}

function QuestionView({
  question,
  state,
  citations,
  focusTarget,
  onChoose,
  onHint,
  onNext,
}: {
  question: QuizQuestion;
  state: QuizState;
  citations: StudyCitation[];
  focusTarget: (node: HTMLDivElement | null) => void;
  onChoose: (option: number) => void;
  onHint: () => void;
  onNext: () => void;
}) {
  const id = useId();
  const chosen = state.chosen[state.index] ?? null;
  const answered = chosen !== null;
  const correct = correctOption(question);
  const hinted = state.hinted[state.index] ?? false;
  const last = state.index + 1 === state.count;
  const answer = question.options[correct]!;
  const picked = chosen === null ? null : question.options[chosen]!;
  // The feedback comes in below the options: in the narrow column it was below the fold
  // (exploration F13), so it's scrolled to as it comes.
  const feedback = useRef<HTMLOutputElement>(null);
  useEffect(() => {
    if (chosen === null) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    feedback.current?.scrollIntoView({
      block: "nearest",
      behavior: reduced ? "auto" : "smooth",
    });
  }, [chosen]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <p id={`${id}-progress`} className="text-xs text-muted-foreground tabular-nums">
          Question {state.index + 1} of {state.count}
        </p>
        <Progress
          aria-labelledby={`${id}-progress`}
          value={((state.index + (answered ? 1 : 0)) / state.count) * 100}
        />
      </div>

      <div
        ref={focusTarget}
        id={`${id}-question`}
        tabIndex={-1}
        className="rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Markdown className="text-base font-medium" links={false}>
          {question.question}
        </Markdown>
      </div>

      <ul aria-labelledby={`${id}-question`} className="grid gap-2">
        {question.options.map((option, index) => {
          const isCorrect = index === correct;
          const isChosen = index === chosen;
          return (
            <li key={option.text}>
              <button
                type="button"
                aria-disabled={answered || undefined}
                onClick={() => {
                  if (!answered) onChoose(index);
                }}
                className={cn(
                  "flex w-full items-start gap-3 rounded-xl border px-3 py-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                  !answered && "hover:bg-muted",
                  answered && "cursor-default",
                  answered &&
                    isCorrect &&
                    "border-emerald-600 bg-emerald-50 dark:border-emerald-500 dark:bg-emerald-950/40",
                  answered &&
                    isChosen &&
                    !isCorrect &&
                    "border-destructive bg-destructive/10 dark:bg-destructive/20",
                  answered && !isCorrect && !isChosen && "text-muted-foreground",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium",
                    answered &&
                      isCorrect &&
                      "border-emerald-600 bg-emerald-600 text-white",
                    answered &&
                      isChosen &&
                      !isCorrect &&
                      "border-destructive bg-destructive text-white",
                  )}
                >
                  {answered && isCorrect ? (
                    <Check className="size-3.5" />
                  ) : answered && isChosen ? (
                    <X className="size-3.5" />
                  ) : (
                    LETTERS[index]
                  )}
                </span>
                <span className="min-w-0 flex-1 pt-0.5 break-words">
                  <span className="sr-only">{LETTERS[index]}: </span>
                  {option.text}
                  {answered && isCorrect && (
                    <span className="sr-only"> (correct answer)</span>
                  )}
                  {answered && isChosen && !isCorrect && (
                    <span className="sr-only"> (your answer)</span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {!answered && question.hint && (
        <div className="flex flex-col gap-2">
          <Button
            variant="ghost"
            size="sm"
            className="self-start"
            aria-expanded={hinted}
            aria-controls={`${id}-hint`}
            onClick={onHint}
          >
            <Lightbulb aria-hidden />
            {hinted ? "Hide hint" : "Hint"}
          </Button>
          <div
            id={`${id}-hint`}
            hidden={!hinted}
            className="rounded-xl bg-muted px-3 py-2"
          >
            <Markdown className="text-[13px]" links={false}>
              {question.hint}
            </Markdown>
          </div>
        </div>
      )}

      {/* Present from the start, filled when the answer is in: screen readers announce it. */}
      <output
        ref={feedback}
        aria-live="polite"
        className="flex flex-col gap-2 scroll-mb-4"
      >
        {picked && (
          <>
            <p
              className={cn(
                "text-sm font-semibold",
                chosen === correct
                  ? "text-emerald-700 dark:text-emerald-400"
                  : "text-destructive",
              )}
            >
              {chosen === correct ? "Right!" : `Not quite. The answer is ${answer.text}.`}
            </p>
            {chosen !== correct && picked.explanation && (
              <Explanation label="Your answer" text={picked.explanation} />
            )}
            {answer.explanation && (
              <Explanation
                label={chosen === correct ? "Why" : "The answer"}
                text={answer.explanation}
              />
            )}
          </>
        )}
      </output>

      {answered && (
        <>
          <SourceRefs citations={citations} />
          <Button className="self-end" onClick={onNext}>
            {last ? "See score" : "Next question"}
          </Button>
        </>
      )}
    </div>
  );
}

function Explanation({ label, text }: { label: string; text: string }) {
  return (
    <div className="rounded-xl bg-muted px-3 py-2">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <Markdown className="text-[13px]" links={false}>
        {text}
      </Markdown>
    </div>
  );
}
