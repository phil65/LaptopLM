// One file per request to the upload route (src/app/api/notebooks/[id]/sources/upload),
// through XMLHttpRequest: fetch() can't report upload progress. The route answers 201,
// or a refusal as `{ error, message }` whose message is for the user.

export type UploadResult = { ok: true } | { ok: false; error: string };

const FAILED = "The upload failed. Check the connection and try again.";

export function uploadMessage(status: number, body: string): string {
  if (status === 401) return "You're signed out. Sign in again to upload.";
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message !== "") {
      return parsed.message;
    }
  } catch {
    // Not our JSON (a proxy's error page): the generic message.
  }
  return FAILED;
}

export function uploadFile(
  notebookId: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<UploadResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: false, error: FAILED });
      return;
    }
    const request = new XMLHttpRequest();
    signal?.addEventListener("abort", () => request.abort(), { once: true });
    request.open("POST", `/api/notebooks/${notebookId}/sources/upload`);
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    });
    request.addEventListener("load", () => {
      if (request.status === 201) resolve({ ok: true });
      else
        resolve({
          ok: false,
          error: uploadMessage(request.status, request.responseText),
        });
    });
    // The server may answer a refusal (413) and close before the body is sent: the
    // browser reports that as a network error.
    request.addEventListener("error", () => resolve({ ok: false, error: FAILED }));
    request.addEventListener("abort", () => resolve({ ok: false, error: FAILED }));
    const form = new FormData();
    form.append("file", file);
    request.send(form);
  });
}
