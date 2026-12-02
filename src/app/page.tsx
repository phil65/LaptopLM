import { NotebookPen } from "lucide-react";
import { Suspense } from "react";

import { AuthErrorToast } from "@/components/auth-error-toast";
import { NewNotebookButton } from "@/components/new-notebook-button";
import { NotebookCard } from "@/components/notebook-card";
import { Skeleton } from "@/components/ui/skeleton";
import { UserMenu } from "@/components/user-menu";
import { requireUser } from "@/lib/auth/session";
import { listNotebooks } from "@/lib/notebooks/queries";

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
        <Suspense fallback={<GridSkeleton />}>
          <NotebookGrid />
        </Suspense>
      </main>
    </div>
  );
}

async function SignedInUser() {
  const user = await requireUser();
  return <UserMenu name={user.name} isGuest={Boolean(user.isAnonymous)} />;
}

async function NotebookGrid() {
  const user = await requireUser();
  const notebooks = await listNotebooks(user.id);
  if (notebooks.length === 0) return <EmptyState />;
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-4">
      {notebooks.map((notebook) => (
        <li key={notebook.id}>
          <NotebookCard
            notebook={{
              id: notebook.id,
              title: notebook.title,
              emoji: notebook.emoji,
              date: dateFormat.format(notebook.createdAt),
              sourceCount: notebook.sourceCount,
            }}
          />
        </li>
      ))}
    </ul>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-col items-center gap-3 rounded-3xl border border-dashed px-6 py-16 text-center">
      <NotebookPen className="size-10 text-muted-foreground" strokeWidth={1.5} />
      <h2 className="text-lg font-semibold">No notebooks yet</h2>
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
