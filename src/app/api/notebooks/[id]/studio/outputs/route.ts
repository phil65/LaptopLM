import { requireApiUser, requireSameOrigin } from "@/lib/auth/session";
import { limitsEnv } from "@/lib/env";
import { createOutputResponse, listOutputsResponse } from "@/lib/studio-outputs/http";

type Context = { params: Promise<{ id: string }> };

// The studio's outputs (task 3.5): the list the studio panel polls while one is being
// made, and new ones (body: createStudioOutputInput, src/lib/studio-outputs/options.ts).
// The work and its tests are in src/lib/studio-outputs/http.ts.
export async function GET(_request: Request, { params }: Context) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return listOutputsResponse(user.id, id);
}

export async function POST(request: Request, { params }: Context) {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return createOutputResponse(user.id, id, request, {
    maxActive: limitsEnv().MAX_ACTIVE_STUDIO_OUTPUTS,
  });
}
