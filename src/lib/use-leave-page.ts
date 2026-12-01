import { useEffect, useState } from "react";

// After the session changes (sign-in, sign-out), a full page load rather than the client
// router: nothing of the previous session's pages may stay in the router cache or in
// React Activity, where Back would show them again. `leaving` keeps the buttons disabled
// until the page unloads, and is reset when the back/forward cache brings the page back
// as it was left.
export function useLeavePage() {
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  return {
    leaving,
    // The browser is on its way elsewhere already (the auth client sends it to GitHub).
    markLeaving: () => setLeaving(true),
    // Replaces the current entry, as router.replace did: Back doesn't return to it.
    leaveTo: (path: string) => {
      setLeaving(true);
      window.location.replace(path);
    },
  };
}
