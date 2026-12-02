"use client";

import { cn } from "cn";
import { SlidersHorizontal } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { getChatSettingsAction, saveChatSettingsAction } from "@/app/actions/chat";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import {
  CHAT_GOALS,
  chatSettingsSchema,
  GOAL_DESCRIPTIONS,
  GOAL_LABELS,
  LENGTH_LABELS,
  MAX_CHAT_INSTRUCTIONS,
  RESPONSE_LENGTHS,
  type ChatSettings,
} from "@/lib/chat/settings";

// "Configure chat" in the chat's header, as NotebookLM has it: the answers' goal
// (default, a learning guide, or the user's own instruction) and their length, stored
// per notebook. The settings are loaded each time the dialog opens, so another tab's
// change shows.

export function ConfigureChat({
  notebookId,
  disabled,
}: {
  notebookId: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<ChatSettings | null>(null);
  // Each opening's load: only the latest one's answer counts (closed and opened again
  // while the first was loading, its answer is old: review #5).
  const opening = useRef(0);

  async function show() {
    const current = ++opening.current;
    setSettings(null);
    setOpen(true);
    const result = await callAction(
      () => getChatSettingsAction({ id: notebookId }),
      "Couldn't load the chat's settings, try again",
    );
    if (current !== opening.current) return;
    if (!result.ok) {
      setOpen(false);
      toast.error(result.error);
      return;
    }
    setSettings(result.settings);
  }

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="rounded-full text-muted-foreground"
        disabled={disabled}
        aria-label="Configure chat"
        onClick={() => void show()}
      >
        <SlidersHorizontal aria-hidden />
        <span className="max-sm:sr-only">Configure</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Configure chat</DialogTitle>
            <DialogDescription>
              How the chat answers in this notebook. Answers stay grounded in your
              sources, with citations.
            </DialogDescription>
          </DialogHeader>
          {settings ? (
            <SettingsForm
              notebookId={notebookId}
              initial={settings}
              onSaved={() => setOpen(false)}
            />
          ) : (
            <p className="text-sm text-muted-foreground" aria-live="polite">
              Loading…
            </p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function SettingsForm({
  notebookId,
  initial,
  onSaved,
}: {
  notebookId: string;
  initial: ChatSettings;
  onSaved: () => void;
}) {
  const id = useId();
  const [goal, setGoal] = useState(initial.goal);
  const [instructions, setInstructions] = useState(initial.instructions);
  const [length, setLength] = useState(initial.length);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = chatSettingsSchema.safeParse({ goal, instructions, length });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Check the settings.");
      return;
    }
    setError(null);
    setSaving(true);
    const result = await callAction(() =>
      saveChatSettingsAction({ id: notebookId, settings: parsed.data }),
    );
    setSaving(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    toast.success("Chat settings saved");
    onSaved();
  }

  return (
    <form onSubmit={submit} className="grid gap-5">
      <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">Goal</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {CHAT_GOALS.map((value) => (
            <label
              key={value}
              className={cn(
                "grid cursor-pointer content-start gap-1 rounded-xl border p-3 text-sm transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                goal === value ? "border-primary bg-primary/5" : "hover:bg-muted",
              )}
            >
              <span className="flex items-center gap-2 font-medium">
                <input
                  type="radio"
                  name={`${id}-goal`}
                  value={value}
                  checked={goal === value}
                  onChange={() => setGoal(value)}
                  className="accent-primary"
                />
                {GOAL_LABELS[value]}
              </span>
              <span className="text-xs text-muted-foreground">
                {GOAL_DESCRIPTIONS[value]}
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {goal === "custom" && (
        <div className="grid gap-2">
          <Label htmlFor={`${id}-instructions`}>How should the chat answer?</Label>
          <Textarea
            id={`${id}-instructions`}
            value={instructions}
            maxLength={MAX_CHAT_INSTRUCTIONS}
            onChange={(event) => setInstructions(event.target.value)}
            placeholder="A role, an audience, a tone or a format: “Answer as a tutor for first-year students, with an example each time.”"
            rows={4}
            // oxlint-disable-next-line jsx-a11y/no-autofocus -- the field the choice opened
            autoFocus
          />
          <p className="text-right text-xs text-muted-foreground tabular-nums">
            {instructions.length}/{MAX_CHAT_INSTRUCTIONS}
          </p>
        </div>
      )}

      <fieldset className="grid gap-2">
        <legend className="mb-2 text-sm font-medium">Response length</legend>
        <div className="flex flex-wrap gap-2">
          {RESPONSE_LENGTHS.map((value) => (
            <label
              key={value}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-full border px-3 py-1.5 text-sm transition-colors has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                length === value ? "border-primary bg-primary/5" : "hover:bg-muted",
              )}
            >
              <input
                type="radio"
                name={`${id}-length`}
                value={value}
                checked={length === value}
                onChange={() => setLength(value)}
                className="accent-primary"
              />
              {LENGTH_LABELS[value]}
            </label>
          ))}
        </div>
      </fieldset>

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" className="rounded-full" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}
