import { requireApiUser } from "@/lib/auth/session";
import { fileResponse } from "@/lib/sources/files";

type Context = { params: Promise<{ sourceId: string }> };

// An uploaded source's file, as a download, to its owner only (anyone, for an example:
// src/lib/sources/files.ts).
// Per request: the session check reads the headers, which ends any prerendering.
export async function GET(_request: Request, { params }: Context) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { sourceId } = await params;
  return fileResponse(user.id, sourceId);
}
