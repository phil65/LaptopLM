import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { UserMenu } from "@/components/user-menu";
import { requireUser } from "@/lib/auth/session";
import { loadChat } from "@/lib/chat/queries";
import { limitsEnv } from "@/lib/env";
import { NotFoundError, requireReadableNotebook } from "@/lib/notebooks/access";
import { sourcesPanel } from "@/lib/sources/queries";
import { listStudioOutputs } from "@/lib/studio-outputs/queries";
import { quotasFor } from "@/lib/usage/limits";

import { ChatPanel } from "./chat-panel";
import { ExampleHeader } from "./example-header";
import { NotebookEmoji, NotebookTitle } from "./notebook-header";
import { SourcesPanel } from "./sources/sources-panel";
import { NotebookWorkspace } from "./sources/workspace";
import { AudioPlayerProvider } from "./studio/audio-player";
import { StudioPanel } from "./studio/studio-panel";

export const metadata: Metadata = { title: "Notebook · LaptopLM" };

type Props = { params: Promise<{ id: string }> };

// The id and the session are request data: the whole workspace streams in behind one
// boundary, and the fallback (the same frame, empty) is the static shell. One boundary,
// so a foreign or missing id shows the 404 and nothing of the frame's content.
export default function NotebookPage({ params }: Props) {
  return (
    <Suspense
      fallback={
        <Workspace
          header={<HeaderSkeleton />}
          sources={<PanelSkeleton title="Sources" />}
          chat={<PanelSkeleton title="Chat" />}
          studio={<PanelSkeleton title="Studio" />}
        />
      }
    >
      <LoadedWorkspace params={params} />
    </Suspense>
  );
}

async function LoadedWorkspace({ params }: Props) {
  const { id } = await params;
  const user = await requireUser();
  let notebook;
  let panel;
  let outputs;
  try {
    // The user's own, or an example (read-only: the panels hide what changes it, and the
    // server refuses those changes anyway).
    notebook = await requireReadableNotebook(user.id, id);
    [panel, outputs] = await Promise.all([
      sourcesPanel(user.id, notebook.id),
      listStudioOutputs(user.id, notebook.id),
    ]);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const limits = limitsEnv();
  // The user's upload cap: guests' is lower (src/lib/usage/limits.ts).
  const maxUploadMb = Math.floor(
    quotasFor(user.isAnonymous ? "guest" : "user").maxUploadBytes / (1024 * 1024),
  );

  return (
    <NotebookWorkspace
      notebookId={notebook.id}
      readOnly={notebook.readOnly}
      initial={panel}
      limits={{ maxUploadMb, maxUrls: limits.MAX_URLS_PER_ADD }}
    >
      {/* Around the columns: playback goes on while the panels and viewers change. */}
      <AudioPlayerProvider>
        <Workspace
          header={
            <>
              {notebook.readOnly ? (
                <ExampleHeader
                  id={notebook.id}
                  emoji={notebook.emoji}
                  title={notebook.title}
                />
              ) : (
                <>
                  <NotebookEmoji id={notebook.id} emoji={notebook.emoji} />
                  <NotebookTitle id={notebook.id} title={notebook.title} />
                </>
              )}
              <div className="ml-auto shrink-0">
                <UserMenu name={user.name} isGuest={Boolean(user.isAnonymous)} />
              </div>
            </>
          }
          sources={<SourcesPanel />}
          chat={
            <Suspense fallback={<PanelSkeleton title="Chat" />}>
              <LoadedChat userId={user.id} notebookId={notebook.id} />
            </Suspense>
          }
          studio={<StudioPanel initial={outputs} />}
        />
      </AudioPlayerProvider>
    </NotebookWorkspace>
  );
}

// The conversation, from the database: its own boundary, so the sources panel doesn't
// wait for it. The notebook was checked above; loadChat checks it again on its own.
async function LoadedChat({
  userId,
  notebookId,
}: {
  userId: string;
  notebookId: string;
}) {
  const messages = await loadChat(userId, notebookId);
  return <ChatPanel initialMessages={messages} />;
}

// Desktop first: three columns from lg (sources and studio a quarter each); narrower,
// they stack and the page scrolls. M5 turns them into tabs on phones. From lg the frame
// is the viewport's height (min-h-0: a flex item is at least as tall as its content), and
// so is the grid's one row, so each column scrolls inside itself.
function Workspace({
  header,
  sources,
  chat,
  studio,
}: {
  header: ReactNode;
  sources: ReactNode;
  chat: ReactNode;
  studio: ReactNode;
}) {
  return (
    // Above the audio player's bar, when it's shown (./studio/audio-player.tsx).
    <div className="flex flex-1 flex-col lg:h-[calc(100dvh-var(--audio-player-space,0px))] lg:min-h-0 lg:flex-none">
      <header className="flex h-14 shrink-0 items-center gap-2 px-3 sm:px-4">
        <Button variant="ghost" size="icon" asChild className="shrink-0 rounded-full">
          <Link href="/" aria-label="Back to notebooks">
            <ArrowLeft />
          </Link>
        </Button>
        {header}
      </header>
      <main className="grid flex-1 gap-3 px-3 pb-3 sm:px-4 sm:pb-4 lg:min-h-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]">
        {sources}
        {chat}
        {studio}
      </main>
    </div>
  );
}

// The loading frame's columns: the same card, its content still coming.
function PanelSkeleton({ title }: { title: string }) {
  return (
    <section
      aria-label={title}
      className="flex min-h-64 min-w-0 flex-col rounded-3xl border bg-card"
    >
      <h2 className="border-b px-5 py-3 text-sm font-medium">{title}</h2>
      <div className="grid gap-3 p-5">
        <Skeleton className="h-9 w-full rounded-full" />
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </section>
  );
}

function HeaderSkeleton() {
  return (
    <>
      <Skeleton className="size-9 rounded-full" />
      <Skeleton className="h-7 w-56" />
    </>
  );
}
