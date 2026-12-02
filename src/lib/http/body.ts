// A request body read with a cap, before anything parses it: a declared Content-Length
// over the cap is refused without reading, and a body without one (chunked) or that lies
// is cut off as soon as it passes the cap. Memory stays at the cap per request, whoever
// sends it (a route reads its body before the session check finds nobody signed in).

export class BodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`The request body is larger than ${maxBytes} bytes`);
  }
}

/**
 * The whole body, at most `maxBytes`; an empty array without one. An abort of `signal`
 * cancels the body and rejects with its reason (a body that trickles in).
 */
export async function readCappedBody(
  request: Request,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const length = Number(request.headers.get("content-length") ?? Number.NaN);
  if (length > maxBytes) throw new BodyTooLargeError(maxBytes);
  signal?.throwIfAborted();
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  // The pending read then ends as if the body had.
  const onAbort = () => void reader.cancel(signal?.reason).catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- a stream is read one chunk at a time
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        // oxlint-disable-next-line no-await-in-loop -- the loop ends here
        await reader.cancel();
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  return Buffer.concat(chunks);
}
