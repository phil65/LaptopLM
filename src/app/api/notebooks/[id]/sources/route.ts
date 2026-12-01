import { requireApiUser } from "@/lib/auth/session";
import { NotFoundError } from "@/lib/notebooks/access";
import { sourcesPanel } from "@/lib/sources/queries";

type Context = { params: Promise<{ id: string }> };

// The sources panel's list and the notebook summary, which the panel polls (SWR) while a
// source or the summary is pending. Per request: the session check reads the headers.
export async function GET(_request: Request, { params }: Context) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  try {
    return Response.json(await sourcesPanel(user.id, id), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof NotFoundError) {
      return Response.json(
        { error: "not-found", message: "Notebook not found" },
        { status: 404 },
      );
    }
    throw error;
  }
}
