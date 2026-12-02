"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { CornerDownRight, LoaderCircle, MessageSquare, Plus, Trash2 } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";

import { clearChatAction, loadChatAction } from "@/app/actions/chat";
import { EmptyState } from "@/components/empty-state";
import { Markdown } from "@/components/markdown";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { callAction } from "@/lib/call-action";
import { cn } from "@/lib/utils";

import { setChatDraft } from "./chat-draft";
import { MakeCopyButton, READ_ONLY_HINT } from "./make-copy-button";
import { onAsk } from "./chat/ask";
import { ChatInput } from "./chat/chat-input";
import { ConfigureChat } from "./chat/configure-chat";
import { Answer, AnswerError, Question, Waiting } from "./chat/conversation";
import {
  beforeNewQuestion,
  chatErrorText,
  chatRequestBody,
  withStoredAnswer,
  type ChatUIMessage,
} from "./chat/messages";
import { PANEL_CLASS, PanelHeader } from "./panel";
import { isPending, searchedCounts, type PanelData } from "./sources/data";
import { useWorkspace } from "./sources/workspace";
import { useWorkspaceLayout } from "./workspace-layout";

// The middle column: the notebook summary (model output, so through <Markdown>), then the
// conversation, the prompt box at the bottom. The server owns the conversation: the
// page's first copy comes from the database (loadChat), and the transport sends only the
// question being answered (src/lib/chat/answer.ts).

function blockedHint(data: PanelData, count: number, readOnly: boolean): string | null {
  // An example: the chat route refuses it (it's not the user's notebook).
  if (readOnly) return READ_ONLY_HINT;
  if (count > 0) return null;
  if (data.sources.length === 0 && data.notes.length === 0) {
    return "Add a source to ask about it.";
  }
  if (data.sources.some((source) => isPending(source.status))) {
    return "Your sources are being read: ask once one is ready, or tick a ready one.";
  }
  // Notes start unticked (exploration F2).
  if (data.sources.length === 0)
    return "Tick a note in the sources panel to ask about it.";
  return "Tick a ready source in the sources panel to ask about it.";
}

// How long to wait before each look for a stopped answer's stored copy: the server
// stores it when it notices the stop, usually within a fraction of a second.
const STORED_COPY_WAITS = [300, 1000, 3000];

// Closer than this to the bottom, the view follows a streaming answer.
const PINNED_PX = 80;

export function ChatPanel({ initialMessages }: { initialMessages: ChatUIMessage[] }) {
  const { notebookId, readOnly, data } = useWorkspace();
  const { notebook } = data;
  const transport = useMemo(
    () =>
      new DefaultChatTransport<ChatUIMessage>({
        api: `/api/notebooks/${notebookId}/chat`,
        prepareSendMessagesRequest: ({ trigger, messages }) => ({
          body: chatRequestBody(trigger, messages),
        }),
      }),
    [notebookId],
  );
  const {
    messages,
    status,
    error,
    sendMessage,
    regenerate,
    stop,
    setMessages,
    clearError,
  } = useChat<ChatUIMessage>({
    id: notebookId,
    messages: initialMessages,
    transport,
    throttle: 50,
  });
  const busy = status === "submitted" || status === "streaming";
  // What an answer searches (the route reads the same at request time).
  const counts = searchedCounts(data);
  const hint = blockedHint(data, counts.sources + counts.notes, readOnly);
  // A new notebook: the empty state, in the middle of the column.
  const blank = data.sources.length === 0 && data.notes.length === 0;

  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const element = scroller.current;
    // An empty chat starts at the top of the summary (M2 milestone review #6).
    if (element && pinned.current && messages.length > 0) {
      element.scrollTop = element.scrollHeight;
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- not read: after each change of the conversation, it scrolls to the end
  }, [messages, status]);

  // A request on its way, from the click until it settles: useChat's status says so only
  // after a render, so a second click in the same moment (a double click on a suggestion
  // or on Try again) would send it twice (review 2.5 #7). Cleared when the request
  // settles, not when the status changes: a request that fails at once may never show
  // as busy (M2 milestone review #1).
  const sending = useRef(false);
  function request(run: () => Promise<void>): void {
    sending.current = true;
    pinned.current = true;
    void run().finally(() => {
      sending.current = false;
    });
  }

  function send(text: string): boolean {
    const question = text.trim();
    if (question === "" || busy || sending.current || hint !== null) return false;
    // After a failed answer: what wasn't stored goes, as a reload would show it.
    if (status === "error") setMessages((list) => beforeNewQuestion(list, error));
    request(() => sendMessage({ text: question }));
    return true;
  }

  // Stop: the server stores what was written so far, with its citations; the live answer
  // gets none (the stream ends here), so its chips would have no passages until a reload.
  // Its stored copy replaces it once it's there (M2 milestone review #5).
  async function stopAnswer() {
    const last = messages.at(-1);
    const id = last?.role === "assistant" ? last.id : null;
    await stop();
    if (id === null) return;
    for (const wait of STORED_COPY_WAITS) {
      // oxlint-disable-next-line no-await-in-loop -- each try waits for the one before
      await new Promise((resolve) => setTimeout(resolve, wait));
      // oxlint-disable-next-line no-await-in-loop -- as above
      const result = await callAction(() => loadChatAction({ id: notebookId }));
      if (!result.ok) return;
      let replaced = false;
      setMessages((list) => {
        const next = withStoredAnswer(list, result.messages, id);
        replaced = next !== null;
        return next ?? list;
      });
      if (replaced) return;
    }
  }

  // Asked from elsewhere on the page (./chat/ask.ts): sent, or when it can't be yet (an
  // answer is being written, nothing is ticked) left in the input. Either way the chat
  // comes into view (on phones it's a tab of its own).
  const { reveal } = useWorkspaceLayout();
  const asked = useEffectEvent((question: string) => {
    if (readOnly) {
      toast.info(READ_ONLY_HINT);
      return;
    }
    reveal("chat");
    if (send(question)) return;
    try {
      setChatDraft(notebookId, question);
    } catch {
      // Storage refused it: the question is lost, as a failed paste would be.
    }
  });
  useEffect(() => onAsk(asked), []);

  const last = messages.at(-1);
  const thinking = status === "submitted" && last?.role !== "assistant";

  return (
    <section aria-label="Chat" className={PANEL_CLASS}>
      <PanelHeader
        title="Chat"
        actions={
          !readOnly && (
            <>
              <ConfigureChat notebookId={notebookId} />
              {messages.length > 0 && (
                <ClearChat
                  notebookId={notebookId}
                  disabled={busy}
                  onCleared={() => {
                    setMessages([]);
                    clearError();
                  }}
                />
              )}
            </>
          )
        }
      />
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(event) => {
          const element = event.currentTarget;
          pinned.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < PINNED_PX;
        }}
      >
        <div
          className={cn(
            "mx-auto grid w-full max-w-2xl grid-cols-1 gap-6 px-5 py-6 sm:px-8",
            blank && messages.length === 0 && "min-h-full content-center",
          )}
        >
          <Summary
            status={notebook.summaryStatus}
            summary={notebook.summary}
            hasSources={data.sources.length > 0}
            hasNotes={data.notes.length > 0}
            reading={data.sources.some((source) => isPending(source.status))}
          />
          {messages.length === 0 &&
            notebook.summaryStatus === "ready" &&
            notebook.suggestedQuestions.length > 0 && (
              <SuggestedQuestions
                questions={notebook.suggestedQuestions}
                disabled={busy || hint !== null}
                onPick={send}
              />
            )}
          {messages.length > 0 && (
            <div className="grid grid-cols-1 gap-6" aria-label="Conversation" role="log">
              {messages.map((message, index) =>
                message.role === "user" ? (
                  <Question key={message.id} message={message} />
                ) : (
                  <Answer
                    key={message.id}
                    message={message}
                    writing={busy && index === messages.length - 1}
                  />
                ),
              )}
              {thinking && <Waiting label="Searching your sources…" />}
              {status === "error" && (
                <AnswerError
                  text={chatErrorText(error)}
                  onRetry={() => {
                    if (busy || sending.current) return;
                    request(() => regenerate());
                  }}
                />
              )}
            </div>
          )}
        </div>
      </div>
      {readOnly ? (
        // In place of the prompt box: an example is read, not asked.
        <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-2 border-t px-4 py-3 text-center text-sm text-muted-foreground sm:px-6">
          <span>{READ_ONLY_HINT}</span>
          <MakeCopyButton notebookId={notebookId} variant="outline" />
        </div>
      ) : (
        <ChatInput
          notebookId={notebookId}
          counts={counts}
          hint={hint}
          empty={blank}
          busy={busy}
          onSend={send}
          onStop={() => void stopAnswer()}
        />
      )}
    </section>
  );
}

function ClearChat({
  notebookId,
  disabled,
  onCleared,
}: {
  notebookId: string;
  disabled: boolean;
  onCleared: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  async function confirm() {
    setClearing(true);
    const result = await callAction(() => clearChatAction({ id: notebookId }));
    setClearing(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    setOpen(false);
    onCleared();
  }
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="rounded-full text-muted-foreground"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Trash2 aria-hidden />
        Clear chat
      </Button>
      {/* Open until the clear is done: closed early, a question sent meanwhile would be
          wiped when it ends (review 2.5 #9). */}
      <AlertDialog open={open} onOpenChange={(next) => setOpen(next || clearing)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear the chat?</AlertDialogTitle>
            <AlertDialogDescription>
              The questions and answers in this notebook are deleted. Saved notes stay.
              This can't be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={clearing}>Cancel</AlertDialogCancel>
            <Button variant="destructive" disabled={clearing} onClick={confirm}>
              {clearing ? "Clearing…" : "Clear chat"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function Summary({
  status,
  summary,
  hasSources,
  hasNotes,
  reading,
}: {
  status: "none" | "pending" | "ready" | "failed";
  summary: string | null;
  hasSources: boolean;
  hasNotes: boolean;
  reading: boolean;
}) {
  const { openAdd, readOnly } = useWorkspace();

  if (status === "pending") {
    return (
      <div
        className="grid gap-3"
        aria-busy="true"
        aria-label="Writing the notebook summary"
      >
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
          Writing the notebook summary…
        </p>
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  if (status === "ready" && summary) {
    return (
      <article aria-label="Notebook summary">
        <Markdown className="text-[15px] leading-7" links={false}>
          {summary}
        </Markdown>
      </article>
    );
  }
  // An example without a summary: nothing to add or retry here.
  if (readOnly && status !== "ready") {
    return (
      <p className="text-sm text-muted-foreground">This example has no summary yet.</p>
    );
  }
  if (status === "failed") {
    return (
      <p className="text-sm text-muted-foreground">
        The notebook summary couldn't be written. It's tried again when the sources
        change.
      </p>
    );
  }
  if (reading) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin" aria-hidden />
        Reading your sources…
      </p>
    );
  }
  if (hasSources) {
    return (
      <p className="text-sm text-muted-foreground">
        None of the sources could be read yet. Retry them, or add others.
      </p>
    );
  }
  // A ticked note can be asked about; the summary is of the sources.
  if (hasNotes) {
    return (
      <p className="text-sm text-muted-foreground">
        Tick a note to ask about it below. Add sources for a summary of the notebook and
        questions to ask.
      </p>
    );
  }
  return (
    <EmptyState
      icon={MessageSquare}
      title="Add a source to get started"
      action={
        <Button variant="outline" className="rounded-full" onClick={() => openAdd()}>
          <Plus />
          Add sources
        </Button>
      }
    >
      Once your sources are read, a summary of the notebook and questions to ask appear
      here.
    </EmptyState>
  );
}

function SuggestedQuestions({
  questions,
  disabled,
  onPick,
}: {
  questions: string[];
  disabled: boolean;
  onPick: (question: string) => boolean;
}) {
  return (
    <section aria-label="Suggested questions" className="@container grid gap-2">
      <h3 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
        Suggested questions
      </h3>
      {/* Side by side when the column is wide enough, not the window: an expanded
          studio viewer leaves the chat narrow. */}
      <ul className="grid gap-2 @xl:grid-cols-3">
        {questions.map((question) => (
          <li key={question} className="flex">
            <button
              type="button"
              disabled={disabled}
              onClick={() => onPick(question)}
              className="flex w-full items-start gap-2 rounded-2xl border bg-background p-3 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60"
            >
              <CornerDownRight
                className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden
              />
              <span>{question}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
