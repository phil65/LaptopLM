import { requireApiUser } from "@/lib/auth/session";
import { notesDownload } from "@/lib/notes/download";

type Context = { params: Promise<{ id: string }> };

// The notebook's notes in one Markdown file ("Export all notes").
export async function GET(_request: Request, { params }: Context) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return notesDownload(user.id, id);
}
