import { requireApiUser } from "@/lib/auth/session";
import { getNote, NoteNotFoundError } from "@/lib/notes/queries";

type Context = { params: Promise<{ noteId: string }> };

// One note for its editor in the sources panel (task 3.2): title, Markdown, citations and
// whether it's indexed. Owner-checked by getNote. The list comes with the panel's data
// (/api/notebooks/[id]/sources).
export async function GET(_request: Request, { params }: Context) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { noteId } = await params;
  try {
    return Response.json(await getNote(user.id, noteId), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof NoteNotFoundError) {
      return Response.json(
        { error: "not-found", message: "Note not found" },
        { status: 404 },
      );
    }
    throw error;
  }
}
