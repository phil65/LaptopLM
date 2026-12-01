import { requireApiUser, requireSameOrigin } from "@/lib/auth/session";
import { uploadResponse } from "@/lib/sources/files";

type Context = { params: Promise<{ id: string }> };

// One file per request, as multipart/form-data in the field `file`. The work and its
// tests are in src/lib/sources/files.ts; here only the origin and the session.
export async function POST(request: Request, { params }: Context) {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return uploadResponse(user.id, id, request);
}
