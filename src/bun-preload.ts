// Preloaded (`bun --preload`) into the Bun processes that run our server modules outside
// Next.js: the worker, migrate.ts and scripts/e2e.ts (package.json, compose.yml) and
// `bun test` (bunfig.toml). Not into `next dev/build/start`, where the marker must keep
// its guard. Server modules import "server-only" so that importing one from a client
// component fails the Next.js build. Outside Next.js the package throws, unless resolved
// with React's "react-server" condition, which would also switch React itself to its
// server build. These processes have no client bundle, so the marker becomes what it is
// on the server: an empty module.
import { plugin } from "bun";

plugin({
  name: "server-only",
  setup(build) {
    build.module("server-only", () => ({ contents: "", loader: "js" }));
  },
});
