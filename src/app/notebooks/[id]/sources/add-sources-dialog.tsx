"use client";

import {
  CircleAlert,
  CircleCheck,
  FileUp,
  Globe,
  LoaderCircle,
  Type,
} from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  type DragEvent,
  type FormEvent,
} from "react";
import { toast } from "sonner";

import { addTextSourceAction, addUrlSourcesAction } from "@/app/actions/sources";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { callAction } from "@/lib/call-action";
import { cn } from "@/lib/utils";

import { UPLOAD_ACCEPT, urlLines } from "./data";
import { DiscoverSources } from "./discover-sources";
import { useWorkspace, type AddTab } from "./workspace";

const ADD_FAILED = "Couldn't add, try again";

// Whether a tab's form is still on screen when its add answers: switched to another tab
// meanwhile (which unmounts it) or the dialog closed and opened again, the add must not
// close the dialog over what the user does now.
function useShown() {
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  return shown;
}

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes("Files");

export function AddSourcesDialog() {
  const { addTab, openAdd, closeAdd, upload, readOnly } = useWorkspace();

  return (
    <Dialog
      open={addTab !== null}
      onOpenChange={(open) => (open ? openAdd() : closeAdd())}
    >
      {/* Files dropped anywhere on the dialog upload (and the Upload tab shows them):
          the browser would otherwise open a file dropped beside the drop zone in place of
          the app. Stopped here, so the sources panel (this portal's parent in React's
          tree) doesn't take them too. */}
      {/* Scrolls on a short screen: the web results and a tab together are taller than
          a phone's. */}
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl"
        onDragOver={(event) => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(event) => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          event.stopPropagation();
          upload([...event.dataTransfer.files]);
        }}
      >
        <DialogHeader>
          <DialogTitle>Add sources</DialogTitle>
          <DialogDescription>
            Answers and summaries are based on the sources you add: documents, web pages
            or text.
          </DialogDescription>
        </DialogHeader>
        {/* An example can't search (the server refuses it too); its dialog isn't offered
            anyway. */}
        {!readOnly && <DiscoverSources onAdded={closeAdd} />}
        <Tabs
          value={addTab ?? "upload"}
          onValueChange={(tab) => openAdd(tab as AddTab)}
          className="min-w-0"
        >
          <TabsList className="w-full">
            <TabsTrigger value="upload">
              <FileUp />
              Upload
            </TabsTrigger>
            <TabsTrigger value="websites">
              <Globe />
              Websites
            </TabsTrigger>
            <TabsTrigger value="text">
              <Type />
              Text
            </TabsTrigger>
          </TabsList>
          <TabsContent value="upload">
            <UploadTab />
          </TabsContent>
          <TabsContent value="websites">
            <WebsitesTab />
          </TabsContent>
          <TabsContent value="text">
            <TextTab />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

function UploadTab() {
  const { limits, uploads, upload } = useWorkspace();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);

  return (
    <div className="grid gap-3 pt-2">
      <div
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        // The dialog uploads what's dropped (AddSourcesDialog).
        onDrop={() => setOver(false)}
        className={cn(
          "flex flex-col items-center gap-2 rounded-2xl border border-dashed px-4 py-8 text-center transition-colors",
          over && "border-primary bg-primary/5",
        )}
      >
        <FileUp className="size-8 text-muted-foreground" strokeWidth={1.5} />
        <p className="font-medium">Drop files here</p>
        <p className="text-xs text-muted-foreground">
          PDF, Word, PowerPoint, images (PNG, JPEG, WebP) and audio (MP3, M4A, WAV, OGG,
          WebM, at most an hour), up to {limits.maxUploadMb} MB each.
        </p>
        <Button type="button" variant="outline" onClick={() => input.current?.click()}>
          Choose files
        </Button>
        <input
          ref={input}
          type="file"
          multiple
          accept={UPLOAD_ACCEPT}
          aria-label="Choose files to upload"
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            const files = [...(event.target.files ?? [])];
            // Choosing the same file again must fire a change too.
            event.target.value = "";
            if (files.length > 0) upload(files);
          }}
        />
      </div>
      {uploads.length > 0 && (
        <ul aria-label="Uploads" className="grid gap-2">
          {uploads.map((item) => (
            <li key={item.key} className="grid gap-1 rounded-lg border px-3 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <UploadState state={item.state} />
                <span className="min-w-0 flex-1 truncate text-sm">{item.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {item.state === "uploading" && `${Math.round(item.progress * 100)} %`}
                  {item.state === "waiting" && "Waiting"}
                  {item.state === "done" && "Added"}
                </span>
              </div>
              {item.state === "uploading" && (
                <Progress
                  value={item.progress * 100}
                  aria-label={`Uploading ${item.name}`}
                />
              )}
              {item.error && (
                <p role="alert" className="text-xs text-destructive">
                  {item.error}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function UploadState({ state }: { state: "waiting" | "uploading" | "done" | "failed" }) {
  switch (state) {
    case "done":
      return <CircleCheck className="size-4 shrink-0 text-emerald-600" aria-hidden />;
    case "failed":
      return <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden />;
    default:
      return (
        <LoaderCircle
          className="size-4 shrink-0 animate-spin text-muted-foreground"
          aria-hidden
        />
      );
  }
}

type LineMessage = { line: number; message: string };

function WebsitesTab() {
  const { notebookId, limits, mutate, closeAdd } = useWorkspace();
  const [text, setText] = useState("");
  const [lineErrors, setLineErrors] = useState<LineMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const shown = useShown();
  const id = useId();
  const lines = urlLines(text);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setLineErrors([]);
    if (lines.length === 0) {
      setError("Enter at least one URL");
      return;
    }
    startTransition(async () => {
      const result = await callAction(
        () => addUrlSourcesAction({ notebookId, urls: lines.map((line) => line.url) }),
        ADD_FAILED,
      );
      if (!result.ok) {
        const perLine = "lines" in result ? (result.lines ?? []) : [];
        // The server numbers the URLs it got; the form, the lines they were on.
        setLineErrors(
          perLine.flatMap(({ index, message }) => {
            const line = lines[index];
            return line ? [{ line: line.line, message }] : [];
          }),
        );
        setError(perLine.length > 0 ? null : result.error);
        return;
      }
      await mutate();
      setText("");
      if (shown.current) closeAdd();
      toast.success(
        result.added === 1 ? "Added 1 website" : `Added ${result.added} websites`,
      );
    });
  }

  const describedBy = [`${id}-help`, lineErrors.length > 0 && `${id}-errors`]
    .filter(Boolean)
    .join(" ");

  return (
    <form onSubmit={submit} className="grid gap-3 pt-2">
      <Label htmlFor={`${id}-urls`}>Website URLs</Label>
      <Textarea
        id={`${id}-urls`}
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder={"https://example.com/article\nhttps://www.youtube.com/watch?v=…"}
        rows={5}
        className="max-h-64 font-mono text-xs md:text-xs"
        aria-invalid={lineErrors.length > 0 || error !== null}
        aria-describedby={describedBy}
      />
      {lineErrors.length > 0 && (
        <ul
          id={`${id}-errors`}
          role="alert"
          className="grid gap-1 text-xs text-destructive"
        >
          {lineErrors.map(({ line, message }) => (
            <li key={line}>
              Line {line}: {message}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <ul
        id={`${id}-help`}
        className="grid list-disc gap-1 pl-4 text-xs text-muted-foreground"
      >
        <li>One URL per line, up to {limits.maxUrls} at once.</li>
        <li>
          YouTube videos come in as their captions, with times to cite; without captions,
          Gemini transcribes the video (up to an hour, counted in your daily audio
          minutes).
        </li>
        <li>
          Only the page's visible text is imported; paywalled articles aren't supported.
        </li>
      </ul>
      <div className="flex items-center justify-end gap-3">
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {lines.length} / {limits.maxUrls}
        </span>
        <Button type="submit" disabled={isPending}>
          {isPending ? "Adding…" : "Add"}
        </Button>
      </div>
    </form>
  );
}

function TextTab() {
  const { notebookId, mutate, closeAdd } = useWorkspace();
  const [fields, setFields] = useState<{ title?: string; text?: string }>({});
  const [error, setError] = useState<string | null>(null);
  // Nothing to add without text (issue #5), as Websites and Search wait for theirs.
  const [empty, setEmpty] = useState(true);
  const [isPending, startTransition] = useTransition();
  const shown = useShown();
  const id = useId();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const title = String(form.get("title") ?? "");
    const text = String(form.get("text") ?? "");
    const element = event.currentTarget;
    setFields({});
    setError(null);
    startTransition(async () => {
      const result = await callAction(
        () => addTextSourceAction({ notebookId, title, text }),
        ADD_FAILED,
      );
      if (!result.ok) {
        const found = "fields" in result ? (result.fields ?? {}) : {};
        setFields(found);
        setError(found.title || found.text ? null : result.error);
        return;
      }
      await mutate();
      element.reset();
      setEmpty(true);
      if (shown.current) closeAdd();
      toast.success("Added the text");
    });
  }

  return (
    <form onSubmit={submit} className="grid gap-3 pt-2">
      <div className="grid gap-2">
        <Label htmlFor={`${id}-title`}>Title (optional)</Label>
        <Input
          id={`${id}-title`}
          name="title"
          maxLength={200}
          aria-invalid={Boolean(fields.title)}
          aria-describedby={fields.title ? `${id}-title-error` : undefined}
        />
        {fields.title && (
          <p id={`${id}-title-error`} className="text-xs text-destructive">
            {fields.title}
          </p>
        )}
      </div>
      <div className="grid gap-2">
        <Label htmlFor={`${id}-text`}>Text</Label>
        <Textarea
          id={`${id}-text`}
          name="text"
          rows={8}
          required
          className="max-h-80"
          placeholder="Paste or type text here"
          onChange={(event) => setEmpty(event.target.value.trim() === "")}
          aria-invalid={Boolean(fields.text)}
          aria-describedby={fields.text ? `${id}-text-error` : undefined}
        />
        {fields.text && (
          <p id={`${id}-text-error`} className="text-xs text-destructive">
            {fields.text}
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" disabled={isPending || empty}>
          {isPending ? "Adding…" : "Add"}
        </Button>
      </div>
    </form>
  );
}
