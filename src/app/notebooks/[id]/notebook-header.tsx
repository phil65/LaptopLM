"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition, type KeyboardEvent } from "react";
import { toast } from "sonner";

import {
  renameNotebookAction,
  setNotebookEmojiAction,
  type ActionResult,
} from "@/app/actions/notebooks";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { callAction } from "@/lib/call-action";

// A field that shows the server's value, changes at once and saves through an action.
function useSavedField(serverValue: string, editing: boolean) {
  const router = useRouter();
  const [value, setValue] = useState(serverValue);
  // The last value saved or taken from the server: what Escape and a failed check go
  // back to, and what "nothing changed" compares with.
  const [saved, setSaved] = useState(serverValue);
  // The server value the field last took over; null asks for the current one again.
  const [synced, setSynced] = useState<string | null>(serverValue);
  const [isPending, startTransition] = useTransition();
  // Numbers the saves: only the latest may roll back, an older one failing must not
  // overwrite a newer edit.
  const latest = useRef(0);

  // A new value from a re-render (our own save coming back, another tab's rename) is
  // taken over once nobody is typing and no save is on its way, so it never replaces an
  // edit in progress.
  if (serverValue !== synced && !editing && !isPending) {
    setSynced(serverValue);
    setValue(serverValue);
    setSaved(serverValue);
  }

  function save(next: string, run: () => Promise<ActionResult>) {
    setValue(next);
    setSaved(next);
    const request = ++latest.current;
    startTransition(async () => {
      const result = await callAction(run);
      // Saved, or a newer save is on its way and its outcome decides.
      if (result.ok || request !== latest.current) return;
      toast.error(result.error);
      if ("notFound" in result && result.notFound) {
        // Deleted meanwhile (another tab): home, where it's gone from the grid.
        startTransition(() => router.replace("/"));
        return;
      }
      // Back to what the server has, once this transition is over.
      setSynced(null);
    });
  }

  return { value, setValue, saved, save };
}

// The title as an input that looks like a heading: saves on blur and Enter, Escape
// puts the saved title back.
export function NotebookTitle({ id, title }: { id: string; title: string }) {
  const [editing, setEditing] = useState(false);
  const { value, setValue, saved, save } = useSavedField(title, editing);
  // Set by Escape: the blur it causes runs before React re-renders with the reverted value,
  // so onBlur would still see the edited one.
  const discard = useRef(false);

  function onBlur() {
    setEditing(false);
    const next = value.trim();
    if (discard.current || next === saved) {
      discard.current = false;
      setValue(saved);
      return;
    }
    if (next === "") {
      setValue(saved);
      toast.error("The title can't be empty");
      return;
    }
    save(next, () => renameNotebookAction({ id, title: next }));
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Enter and Escape belong to the input method while it composes (Japanese, Chinese).
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.blur();
    } else if (event.key === "Escape") {
      discard.current = true;
      event.currentTarget.blur();
    }
  }

  return (
    <input
      aria-label="Notebook title"
      value={value}
      maxLength={200}
      onChange={(event) => setValue(event.target.value)}
      onFocus={() => setEditing(true)}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      className="min-w-0 flex-1 truncate rounded-lg border border-transparent bg-transparent px-2 py-1 text-lg font-medium outline-none hover:border-border focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:text-xl"
    />
  );
}

// Until M1 picks one from the sources, as NotebookLM does: a short list to choose from.
const EMOJIS =
  "📓 📚 📝 🔬 🧪 🧬 🧠 💡 📈 💼 ⚖️ 🏛️ 🌍 🌱 🩺 💻 🎨 🎵 🎬 ✈️ 🍳 ⚽ 🚀 ⭐".split(" ");

export function NotebookEmoji({ id, emoji }: { id: string; emoji: string }) {
  const { value: current, save } = useSavedField(emoji, false);

  function choose(next: string) {
    if (next === current) return;
    save(next, () => setNotebookEmojiAction({ id, emoji: next }));
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-lg"
          aria-label="Change the notebook's emoji"
          className="shrink-0 rounded-full text-2xl"
        >
          {current}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto">
        <DropdownMenuLabel>Emoji</DropdownMenuLabel>
        <div className="grid grid-cols-8 gap-0.5">
          {EMOJIS.map((option) => (
            <DropdownMenuItem
              key={option}
              onSelect={() => choose(option)}
              aria-label={option}
              className="justify-center text-xl data-[current=true]:bg-muted"
              data-current={option === current}
            >
              {option}
            </DropdownMenuItem>
          ))}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
