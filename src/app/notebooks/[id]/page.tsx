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
import { PANEL_CLASS, PanelHeader } from "./panel";
import { SourcesPanel } from "./sources/sources-panel";
import { NotebookWorkspace } from "./sources/workspace";
import { AudioPlayerProvider } from "./studio/audio-player";
import { StudioPanel } from "./studio/studio-panel";
import { WorkspaceColumns, WorkspaceLayout } from "./workspace-layout";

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

// The frame is the viewport's height (above the audio player's bar, when it's shown:
// ./studio/audio-player.tsx), and so is the grid's one row, so each column scrolls inside
// itself. The columns' layout (collapsible from lg, tabs narrower) is ./workspace-layout.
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
    <WorkspaceLayout>
      <div className="flex h-[calc(100dvh-var(--audio-player-space,0px))] min-h-0 flex-none flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 px-3 sm:px-4">
          <Button variant="ghost" size="icon" asChild className="shrink-0 rounded-full">
            <Link href="/" aria-label="Back to notebooks">
              <ArrowLeft />
            </Link>
          </Button>
          {header}
        </header>
        <WorkspaceColumns sources={sources} chat={chat} studio={studio} />
      </div>
    </WorkspaceLayout>
  );
}

// The loading frame's columns: the same cards, the shapes of what's coming in them
// (buttons and rows, the summary and the prompt box, the studio's tiles), so nothing
// jumps when it arrives.
function PanelSkeleton({ title }: { title: "Sources" | "Chat" | "Studio" }) {
  return (
    <section aria-label={title} aria-busy="true" className={PANEL_CLASS}>
      <PanelHeader title={title} />
      {title === "Sources" ? (
        <div className="grid gap-3 p-4">
          <div className="grid grid-cols-2 gap-2">
            <Skeleton className="h-9 rounded-full" />
            <Skeleton className="h-9 rounded-full" />
          </div>
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} className="h-8 w-full rounded-lg" />
          ))}
        </div>
      ) : title === "Chat" ? (
        <>
          <div className="mx-auto grid w-full max-w-2xl flex-1 content-start gap-3 px-5 py-6 sm:px-8">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-11/12" />
            <Skeleton className="h-4 w-4/5" />
          </div>
          <div className="border-t px-4 py-3 sm:px-6">
            <Skeleton className="mx-auto h-12 w-full max-w-2xl rounded-3xl" />
          </div>
        </>
      ) : (
        <div className="grid grid-cols-2 gap-2 p-4">
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className="h-20 rounded-xl" />
          ))}
        </div>
      )}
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
