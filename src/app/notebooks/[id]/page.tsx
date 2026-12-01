import {
  ArrowLeft,
  FileText,
  MessageSquare,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { UserMenu } from "@/components/user-menu";
import { requireUser } from "@/lib/auth/session";
import { NotFoundError, requireNotebook } from "@/lib/notebooks/access";

import { NotebookEmoji, NotebookTitle } from "./notebook-header";

export const metadata: Metadata = { title: "Notebook · LaptopLM" };

type Props = { params: Promise<{ id: string }> };

// The id and the session are request data: the whole workspace streams in behind one
// boundary, and the fallback (the same frame, empty) is the static shell. One boundary,
// so a foreign or missing id shows the 404 and nothing of the frame's content.
export default function NotebookPage({ params }: Props) {
  return (
    <Suspense fallback={<Workspace header={<HeaderSkeleton />} />}>
      <LoadedWorkspace params={params} />
    </Suspense>
  );
}

async function LoadedWorkspace({ params }: Props) {
  const { id } = await params;
  const user = await requireUser();
  let notebook;
  try {
    notebook = await requireNotebook(user.id, id);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }

  return (
    <Workspace
      header={
        <>
          <NotebookEmoji id={notebook.id} emoji={notebook.emoji} />
          <NotebookTitle id={notebook.id} title={notebook.title} />
          <div className="ml-auto shrink-0">
            <UserMenu name={user.name} isGuest={Boolean(user.isAnonymous)} />
          </div>
        </>
      }
    />
  );
}

// Desktop first: three columns from lg (sources and studio a quarter each); narrower,
// they stack and the page scrolls. M5 turns them into tabs on phones.
function Workspace({ header }: { header: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col lg:h-dvh">
      <header className="flex h-14 shrink-0 items-center gap-2 px-3 sm:px-4">
        <Button variant="ghost" size="icon" asChild className="shrink-0 rounded-full">
          <Link href="/" aria-label="Back to notebooks">
            <ArrowLeft />
          </Link>
        </Button>
        {header}
      </header>
      <main className="grid flex-1 gap-3 px-3 pb-3 sm:px-4 sm:pb-4 lg:min-h-0 lg:grid-cols-[1fr_2fr_1fr]">
        <Panel title="Sources" icon={FileText}>
          Sources you add appear here
        </Panel>
        <Panel title="Chat" icon={MessageSquare}>
          Add a source to start chatting
        </Panel>
        <Panel title="Studio" icon={Sparkles}>
          Studio outputs appear here
        </Panel>
      </main>
    </div>
  );
}

function Panel({
  title,
  icon: Icon,
  children,
}: {
  title: string;
  icon: LucideIcon;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="flex min-h-64 min-w-0 flex-col rounded-3xl border bg-card"
    >
      <h2 className="border-b px-5 py-3 text-sm font-medium">{title}</h2>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <Icon className="size-8 text-muted-foreground" strokeWidth={1.5} />
        <p className="text-sm text-muted-foreground">{children}</p>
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
