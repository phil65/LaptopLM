import { requireApiUser } from "@/lib/auth/session";
import { usageSummary } from "@/lib/usage/summary";

// The user menu's usage indicator: today's counts and budget share (src/lib/usage/
// summary.ts), read when the menu opens.
export async function GET() {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  const summary = await usageSummary(user.id);
  if (!summary) {
    return Response.json(
      { error: "not-found", message: "This account no longer exists." },
      { status: 404 },
    );
  }
  return Response.json(summary, { headers: { "Cache-Control": "private, no-store" } });
}
