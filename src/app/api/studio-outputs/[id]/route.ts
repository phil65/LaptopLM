import { requireApiUser, requireSameOrigin } from "@/lib/auth/session";
import {
  deleteOutputResponse,
  outputResponse,
  renameOutputResponse,
} from "@/lib/studio-outputs/http";

type Context = { params: Promise<{ id: string }> };

// One studio output (task 3.5): with its content for its viewer, renamed (`{ title }`)
// or deleted. Owner-checked by the queries; the work is in src/lib/studio-outputs/http.ts.
export async function GET(_request: Request, { params }: Context) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return outputResponse(user.id, id);
}

export async function PATCH(request: Request, { params }: Context) {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return renameOutputResponse(user.id, id, request);
}

export async function DELETE(request: Request, { params }: Context) {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return deleteOutputResponse(user.id, id);
}
