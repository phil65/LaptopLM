import { anonymousClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

// Same origin as the app, so no baseURL: the client calls /api/auth on the current host.
export const authClient = createAuthClient({
  plugins: [anonymousClient()],
});
