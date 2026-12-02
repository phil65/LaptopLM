"use client";

import { LogOut, Monitor, Moon, Sun, UserRound, type LucideIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { authClient } from "@/lib/auth/client";
import { useLeavePage } from "@/lib/use-leave-page";

// The theme (next-themes, kept in localStorage): following the system is the default;
// the menu lets it be set apart from it (exploration F13).
const THEMES: { value: string; label: string; icon: LucideIcon }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

export function UserMenu({ name, isGuest }: { name: string; isGuest: boolean }) {
  const { theme, setTheme } = useTheme();
  const [isPending, startTransition] = useTransition();
  const { leaving, markLeaving, leaveTo } = useLeavePage();

  function signOut() {
    startTransition(async () => {
      const { error } = await authClient.signOut();
      if (error) {
        toast.error(error.message || "Sign-out failed, please try again");
        return;
      }
      leaveTo("/sign-in");
    });
  }

  // With the guest's session cookie: Better Auth links the GitHub account, and the
  // anonymous plugin's onLinkAccount moves the guest's notebooks over. The way back from
  // github.com is a full page load, to `/?error=…` if linking failed (the guest stays).
  function signInWithGitHub() {
    startTransition(async () => {
      const { error } = await authClient.signIn.social({
        provider: "github",
        callbackURL: "/",
        errorCallbackURL: "/",
      });
      if (error) {
        toast.error(
          error.status === 429
            ? "Too many sign-in attempts, try again in a moment"
            : error.message || "Sign-in failed, please try again",
        );
        return;
      }
      // On success the client is sending the browser to github.com.
      markLeaving();
    });
  }

  const label = isGuest ? "Guest" : name;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" disabled={isPending || leaving} className="max-w-48">
          <UserRound />
          <span className="truncate">{label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="truncate">
          {isGuest ? "Signed in as a guest" : `Signed in as ${name}`}
        </DropdownMenuLabel>
        {isGuest && (
          <>
            <DropdownMenuItem onSelect={signInWithGitHub}>
              <GitHubIcon />
              Sign in with GitHub
            </DropdownMenuItem>
            <p className="px-1.5 pb-1 text-xs text-muted-foreground">
              Your notebooks come with you.
            </p>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
          Theme
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup value={theme ?? "system"} onValueChange={setTheme}>
          {THEMES.map(({ value, label: themeLabel, icon: Icon }) => (
            <DropdownMenuRadioItem key={value} value={value}>
              <Icon aria-hidden />
              {themeLabel}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={signOut}>
          <LogOut />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// lucide dropped its brand icons; GitHub's mark (simple-icons, CC0).
function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3.276.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}
