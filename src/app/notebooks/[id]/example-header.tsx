import { MakeCopyButton } from "./make-copy-button";

// An example's emoji and title in the notebook's header, in place of the editable ones
// (notebook-header.tsx), with what can be done with it.
export function ExampleHeader({
  id,
  emoji,
  title,
}: {
  id: string;
  emoji: string;
  title: string;
}) {
  return (
    <>
      <span
        className="flex size-10 shrink-0 items-center justify-center text-2xl"
        aria-hidden
      >
        {emoji}
      </span>
      <h1 className="min-w-0 truncate px-1 text-lg font-medium sm:text-xl">{title}</h1>
      <span className="hidden shrink-0 rounded-full border px-2 py-0.5 text-xs text-muted-foreground sm:inline">
        Example · read-only
      </span>
      <MakeCopyButton notebookId={id} compact className="ml-1" />
    </>
  );
}
