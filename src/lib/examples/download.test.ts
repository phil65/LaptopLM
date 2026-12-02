import { describe, expect, test } from "bun:test";

import { download } from "./download";

const PDF = new TextEncoder().encode("%PDF-1.7\n...");

// What the sites answer, by URL; anything else is a 404.
function sites(answers: Record<string, () => Response>) {
  const asked: string[] = [];
  const get = async (url: URL) => {
    asked.push(url.href);
    return answers[url.href]?.() ?? new Response("missing", { status: 404 });
  };
  return { get, asked };
}

const redirect = (location: string) =>
  new Response(null, { status: 302, headers: { location } });

describe("download (security review INPUT-6)", () => {
  test("a PDF, also after https redirects", async () => {
    const { get, asked } = sites({
      "https://site.example/a.pdf": () => redirect("/b.pdf"),
      "https://site.example/b.pdf": () => new Response(PDF),
    });
    expect(await download("https://site.example/a.pdf", { fetch: get })).toEqual(PDF);
    expect(asked).toEqual(["https://site.example/a.pdf", "https://site.example/b.pdf"]);
  });

  test("a redirect to plain http (a name inside the network) isn't followed", async () => {
    const { get, asked } = sites({
      "https://site.example/a.pdf": () => redirect("http://docler:9090/v1/convert"),
    });
    await expect(download("https://site.example/a.pdf", { fetch: get })).rejects.toThrow(
      "not https",
    );
    expect(asked).toEqual(["https://site.example/a.pdf"]);
  });

  test("a body past the cap is refused while it streams", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const { get } = sites({ "https://site.example/a.pdf": () => new Response(endless) });
    await expect(
      download("https://site.example/a.pdf", { fetch: get, maxBytes: 10 * 1024 }),
    ).rejects.toThrow("too large");
    expect(pulled).toBeLessThan(20);
  });

  test("bodies not read are cancelled: a redirect's, an error's (review of the M7 fixes)", async () => {
    const cancelled: string[] = [];
    const body = (name: string) =>
      new ReadableStream<Uint8Array>({
        cancel: () => {
          cancelled.push(name);
        },
      });
    const { get } = sites({
      "https://site.example/a.pdf": () =>
        new Response(body("redirect"), {
          status: 302,
          headers: { location: "/b.pdf" },
        }),
      "https://site.example/b.pdf": () => new Response(body("error"), { status: 403 }),
    });
    await expect(download("https://site.example/a.pdf", { fetch: get })).rejects.toThrow(
      "HTTP 403",
    );
    expect(cancelled).toEqual(["redirect", "error"]);
  });

  test("too many redirects", async () => {
    const { get } = sites({ "https://site.example/a.pdf": () => redirect("/a.pdf") });
    await expect(download("https://site.example/a.pdf", { fetch: get })).rejects.toThrow(
      "too many redirects",
    );
  });
});
