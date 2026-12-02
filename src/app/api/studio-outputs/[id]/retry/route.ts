import { requireApiUser, requireSameOrigin } from "@/lib/auth/session";
import { limitsEnv } from "@/lib/env";
import { retryOutputResponse } from "@/lib/studio-outputs/http";

type Context = { params: Promise<{ id: string }> };

// A failed studio output, made again (task 3.5): src/lib/studio-outputs/http.ts.
export async function POST(request: Request, { params }: Context) {
  const refused = requireSameOrigin(request);
  if (refused) return refused;
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const { id } = await params;
  return retryOutputResponse(user.id, id, {
    maxActive: limitsEnv().MAX_ACTIVE_STUDIO_OUTPUTS,
  });
}
