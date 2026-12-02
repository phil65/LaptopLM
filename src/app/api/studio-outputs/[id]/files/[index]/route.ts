import { requireApiUser } from "@/lib/auth/session";
import { outputFileResponse } from "@/lib/studio-outputs/files";

type Context = { params: Promise<{ id: string; index: string }> };

// A studio output's file (audio, video, slides, an image, a PDF or PPTX), to the owner of
// its notebook only (anyone, for an example), with byte ranges for seeking (src/lib/studio-outputs/files.ts). Per
// request: the session check reads the headers, which ends any prerendering.
export async function GET(request: Request, { params }: Context) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id, index } = await params;
  return outputFileResponse(user.id, id, index, request);
}
