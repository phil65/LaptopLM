import { requireApiUser } from "@/lib/auth/session";
import { SourceNotFoundError, getSource } from "@/lib/sources/queries";

type Context = { params: Promise<{ sourceId: string }> };

// One source for its view in the sources panel: metadata, summary, topics and the full
// Markdown (rendered by the client through <Markdown>). Owner-checked by getSource.
export async function GET(_request: Request, { params }: Context) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { sourceId } = await params;
  try {
    return Response.json(await getSource(user.id, sourceId), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof SourceNotFoundError) {
      return Response.json(
        { error: "not-found", message: "Source not found" },
        { status: 404 },
      );
    }
    throw error;
  }
}
