import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

// A stand-in for docler-api's `POST /v1/convert`: it records each request (the multipart
// form as docler would read it) and answers with what the test set.

export type DoclerRequest = {
  path: string;
  authorization: string | undefined;
  converter: string | null;
  images: string | null;
  fileName: string | null;
  fileType: string | null;
  fileSize: number;
};

export type DoclerReply = (request: DoclerRequest, res: ServerResponse) => void;

export function convertResponse(
  content: string,
  document: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    document: {
      content,
      title: "source.pdf",
      author: null,
      created: null,
      modified: null,
      source_path: "source.pdf",
      mime_type: "application/pdf",
      metadata: {},
      ...document,
    },
    images: [],
    chunks: null,
  };
}

export function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

const defaultReply: DoclerReply = (_request, res) =>
  json(res, 200, convertResponse("# Text"));

async function readForm(req: IncomingMessage): Promise<DoclerRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const form = await new Request("http://docler.test/", {
    method: "POST",
    headers: { "content-type": req.headers["content-type"] ?? "" },
    body: Buffer.concat(chunks),
  }).formData();
  const file = form.get("file");
  const isFile = typeof file === "object" && file !== null;
  return {
    path: req.url ?? "",
    authorization: req.headers.authorization,
    converter: form.get("converter") as string | null,
    images: form.get("images") as string | null,
    fileName: isFile ? (file as File).name : null,
    fileType: isFile ? (file as File).type : null,
    fileSize: isFile ? (file as File).size : 0,
  };
}

export async function startDoclerMock(): Promise<{
  url: string;
  requests: DoclerRequest[];
  reply(handler: DoclerReply): void;
  close(): Promise<void>;
}> {
  const requests: DoclerRequest[] = [];
  let handler: DoclerReply = defaultReply;
  const server: Server = createServer((req, res) => {
    readForm(req).then(
      (request) => {
        requests.push(request);
        handler(request, res);
      },
      () => res.writeHead(400).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    reply(next) {
      handler = next;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
