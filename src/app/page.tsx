import { NotebookPen } from "lucide-react";
import { Suspense } from "react";

import { AuthErrorToast } from "@/components/auth-error-toast";
import { NewNotebookButton } from "@/components/new-notebook-button";
import { NotebookCard } from "@/components/notebook-card";
import { Skeleton } from "@/components/ui/skeleton";
import { UserMenu } from "@/components/user-menu";
import { requireUser } from "@/lib/auth/session";
import {
  listExampleNotebooks,
  listNotebooks,
  type NotebookListItem,
} from "@/lib/notebooks/queries";

// "1 Dec 2026". In the server's time zone: the card shows the server's text as is, so
// there's nothing for hydration to disagree on.
const dateFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

// The frame prerenders into the static shell; what depends on the session (the user
// menu, the notebooks) streams in behind boundaries, as Cache Components requires.
export default function Home() {
  return (
    <div className="flex flex-1 flex-col">
      {/* A guest's GitHub link that failed comes back here (errorCallbackURL). */}
      <AuthErrorToast />
      <header className="flex h-14 items-center justify-between gap-4 px-4 sm:px-6">
        <span className="text-lg font-semibold">💻 LaptopLM</span>
        <Suspense fallback={<Skeleton className="h-8 w-24" />}>
          <SignedInUser />
        </Suspense>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 pt-6 pb-12 sm:px-6">
        <div className="mb-6 flex items-center justify-between gap-4">
          <h1 className="text-2xl font-semibold">Notebooks</h1>
          <NewNotebookButton />
        </div>
        <Suspense fallback={null}>
          <ExampleGrid />
        </Suspense>
        <section aria-labelledby="own-heading">
          <h2 id="own-heading" className="mb-4 text-lg font-semibold">
            Your notebooks
          </h2>
          <Suspense fallback={<GridSkeleton />}>
            <NotebookGrid />
          </Suspense>
        </section>
      </main>
    </div>
  );
}

async function SignedInUser() {
  const user = await requireUser();
  return <UserMenu name={user.name} isGuest={Boolean(user.isAnonymous)} />;
}

function cardData(notebook: NotebookListItem) {
  return {
    id: notebook.id,
    title: notebook.title,
    emoji: notebook.emoji,
    date: dateFormat.format(notebook.createdAt),
    sourceCount: notebook.sourceCount,
  };
}

// Prepared notebooks everyone can open, read-only (the spec's Example notebook), above
// the user's own. Nothing until the seed has made them.
async function ExampleGrid() {
  // Signed in, as the rest of the page: the proxy sends anyone else to the sign-in.
  await requireUser();
  const examples = await listExampleNotebooks();
  if (examples.length === 0) return null;
  return (
    <section aria-labelledby="examples-heading" className="mb-10">
      <h2 id="examples-heading" className="mb-1 text-lg font-semibold">
        Example notebooks
      </h2>
      <p className="mb-4 text-sm text-muted-foreground">
        Open one to read its sources, summary, notes and studio outputs. Make a copy to
        chat with it and create your own.
      </p>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-4">
        {examples.map((notebook) => (
          <li key={notebook.id}>
            <NotebookCard notebook={cardData(notebook)} example />
          </li>
        ))}
      </ul>
    </section>
  );
}

async function NotebookGrid() {
  const user = await requireUser();
  const notebooks = await listNotebooks(user.id);
  if (notebooks.length === 0) return <EmptyState />;
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-4">
      {notebooks.map((notebook) => (
        <li key={notebook.id}>
          <NotebookCard notebook={cardData(notebook)} />
        </li>
      ))}
    </ul>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-col items-center gap-3 rounded-3xl border border-dashed px-6 py-16 text-center">
      <NotebookPen className="size-10 text-muted-foreground" strokeWidth={1.5} />
      <h3 className="text-lg font-semibold">No notebooks yet</h3>
      <p className="max-w-sm text-sm text-muted-foreground">
        A notebook holds your sources, a chat about them and what you make from them.
      </p>
      <NewNotebookButton size="lg" />
    </div>
  );
}

function GridSkeleton() {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-4">
      {Array.from({ length: 4 }, (_, index) => (
        <Skeleton key={index} className="h-44 rounded-2xl" />
      ))}
    </div>
  );
}
