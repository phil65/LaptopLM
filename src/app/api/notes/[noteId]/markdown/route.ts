import { requireApiUser } from "@/lib/auth/session";
import { noteDownload } from "@/lib/notes/download";

type Context = { params: Promise<{ noteId: string }> };

// A note as a Markdown file ("Export as Markdown" in the note's menu).
export async function GET(_request: Request, { params }: Context) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { noteId } = await params;
  return noteDownload(user.id, noteId);
}
