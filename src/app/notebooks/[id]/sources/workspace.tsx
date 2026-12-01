"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import useSWR, { type KeyedMutator } from "swr";

import { fetchJson, panelInterval, panelKey, precheckFile, type PanelData } from "./data";
import { uploadFile } from "./upload";

// The notebook's client state, shared by the sources panel and the chat column: the
// polled list and summary (SWR, from the server's first copy), the add-sources dialog
// (the chat's empty state opens it too) and the uploads, which go on while the dialog is
// closed.

export type Limits = { maxUploadMb: number; maxUrls: number };

export type Upload = {
  key: string;
  name: string;
  progress: number;
  state: "waiting" | "uploading" | "done" | "failed";
  error?: string;
};

export type AddTab = "upload" | "websites" | "text";

type Workspace = {
  notebookId: string;
  limits: Limits;
  data: PanelData;
  // The list couldn't be loaded (the notebook is gone, the server is down).
  loadError: Error | undefined;
  mutate: KeyedMutator<PanelData>;
  addTab: AddTab | null;
  openAdd: (tab?: AddTab) => void;
  closeAdd: () => void;
  uploads: Upload[];
  upload: (files: File[]) => void;
};

const WorkspaceContext = createContext<Workspace | null>(null);

export function useWorkspace(): Workspace {
  const value = use(WorkspaceContext);
  if (!value) throw new Error("useWorkspace outside <NotebookWorkspace>");
  return value;
}

// A few at once: one request per file, and a dozen dropped PDFs shouldn't hold a dozen
// connections.
const PARALLEL_UPLOADS = 3;

export function NotebookWorkspace({
  notebookId,
  initial,
  limits,
  children,
}: {
  notebookId: string;
  initial: PanelData;
  limits: Limits;
  children: ReactNode;
}) {
  const router = useRouter();
  // A number, not SWR's function form: SWR asks that function once when it sets up its
  // timer and only again from the timer, so polling that stopped (all settled) would
  // never start again after an add. A changed number restarts the timer.
  const [interval, setPollInterval] = useState(() => panelInterval(initial));
  const { data, error, mutate } = useSWR(panelKey(notebookId), fetchJson<PanelData>, {
    fallbackData: initial,
    refreshInterval: interval,
  });
  const nextInterval = panelInterval(data);
  if (nextInterval !== interval) setPollInterval(nextInterval);
  const [addTab, setAddTab] = useState<AddTab | null>(null);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const queue = useRef<{ key: string; file: File }[]>([]);
  const running = useRef(0);

  // The summary job may pick the notebook's emoji: the header (server data) follows once
  // it's written.
  const summaryStatus = data.notebook.summaryStatus;
  const previous = useRef(summaryStatus);
  useEffect(() => {
    if (previous.current === "pending" && summaryStatus === "ready") router.refresh();
    previous.current = summaryStatus;
  }, [router, summaryStatus]);

  const update = useCallback((key: string, change: Partial<Upload>) => {
    setUploads((list) =>
      list.map((item) => (item.key === key ? { ...item, ...change } : item)),
    );
  }, []);

  // Named, so a finished upload can start the next one.
  const pump = useCallback(
    function pump() {
      while (running.current < PARALLEL_UPLOADS && queue.current.length > 0) {
        const next = queue.current.shift()!;
        running.current++;
        update(next.key, { state: "uploading" });
        void uploadFile(notebookId, next.file, (progress) =>
          update(next.key, { progress }),
        )
          .then((result) => {
            update(
              next.key,
              result.ok
                ? { state: "done", progress: 1 }
                : { state: "failed", error: result.error },
            );
            if (result.ok) void mutate();
          })
          .finally(() => {
            running.current--;
            pump();
          });
      }
    },
    [mutate, notebookId, update],
  );

  const upload = useCallback(
    (files: File[]) => {
      const added: Upload[] = files.map((file) => {
        const key = crypto.randomUUID();
        const refused = precheckFile(file, limits.maxUploadMb);
        if (!refused) queue.current.push({ key, file });
        return refused
          ? { key, name: file.name, progress: 0, state: "failed", error: refused }
          : { key, name: file.name, progress: 0, state: "waiting" };
      });
      setUploads((list) => [...list, ...added]);
      setAddTab("upload");
      pump();
    },
    [limits.maxUploadMb, pump],
  );

  const openAdd = useCallback((tab: AddTab = "upload") => setAddTab(tab), []);
  const closeAdd = useCallback(() => {
    setAddTab(null);
    // What's finished goes; uploads still running stay for the next opening.
    setUploads((list) =>
      list.filter((item) => item.state === "waiting" || item.state === "uploading"),
    );
  }, []);

  const value = useMemo(
    () => ({
      notebookId,
      limits,
      data,
      loadError: error as Error | undefined,
      mutate,
      addTab,
      openAdd,
      closeAdd,
      uploads,
      upload,
    }),
    [notebookId, limits, data, error, mutate, addTab, openAdd, closeAdd, uploads, upload],
  );

  return <WorkspaceContext value={value}>{children}</WorkspaceContext>;
}
