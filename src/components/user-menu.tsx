"use client";

import { LogOut, Monitor, Moon, Sun, UserRound, type LucideIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { useEffect, useState, useTransition } from "react";
import { toast } from "sonner";
import useSWR from "swr";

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
import { Progress } from "@/components/ui/progress";
import { authClient } from "@/lib/auth/client";
import type { UsageSummary } from "@/lib/usage/summary";
import { useLeavePage } from "@/lib/use-leave-page";

// The theme (next-themes, kept in localStorage): following the system is the default;
// the menu lets it be set apart from it (exploration F13).
const THEMES: { value: string; label: string; icon: LucideIcon }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

// "See your usage" where a limit refused something (the studio's notice, a toast): the
// menu opens itself with today's counts.
const USAGE_EVENT = "laptoplm:usage";

export function showUsage(): void {
  window.dispatchEvent(new Event(USAGE_EVENT));
}

export const USAGE_URL = "/api/usage";

async function fetchUsage(url: string): Promise<UsageSummary> {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error("Couldn't load your usage");
  return (await response.json()) as UsageSummary;
}

export function UserMenu({ name, isGuest }: { name: string; isGuest: boolean }) {
  const { theme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(USAGE_EVENT, show);
    return () => window.removeEventListener(USAGE_EVENT, show);
  }, []);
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
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" disabled={isPending || leaving} className="max-w-48">
          <UserRound />
          <span className="truncate">{label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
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
        {open && <Usage isGuest={isGuest} />}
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

// Today's limits, loaded each time the menu opens: what's left of each count and how
// much of the AI budget is spent. One menu item, so the arrow keys reach it, named by
// the whole summary for screen readers (a menu reads only its items); selecting it does
// nothing, the menu stays open.
function Usage({ isGuest }: { isGuest: boolean }) {
  const { data, error } = useSWR(USAGE_URL, fetchUsage, {
    revalidateOnMount: true,
    revalidateOnFocus: false,
    dedupingInterval: 0,
    shouldRetryOnError: false,
  });
  const percent = data ? Math.round(data.budgetUsed * 100) : 0;
  const hint = isGuest ? "Sign in with GitHub to raise these limits." : "";
  const name = error
    ? "Usage today: couldn't load your usage."
    : !data
      ? "Usage today: loading."
      : [
          `Usage today: AI budget ${percent}% used.`,
          ...data.items.map(
            (item) =>
              `${item.label}: ${Math.max(0, item.max - item.used)} of ${item.max} left.`,
          ),
          hint,
        ]
          .filter(Boolean)
          .join(" ");
  return (
    <DropdownMenuItem
      aria-label={name}
      onSelect={(event) => event.preventDefault()}
      className="grid cursor-default gap-2 py-1 text-xs focus:bg-muted/50"
    >
      <p className="text-muted-foreground">Usage today</p>
      {/* A refresh that failed: not the counts from before, which may be wrong now. */}
      {error ? (
        <p className="text-muted-foreground">Couldn&apos;t load your usage.</p>
      ) : !data ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : (
        <>
          <div className="grid gap-1">
            <p className="flex justify-between gap-2">
              <span>AI budget</span>
              <span className="text-muted-foreground tabular-nums">{percent}% used</span>
            </p>
            <Progress
              value={percent}
              className={percent >= 100 ? "*:bg-destructive" : undefined}
            />
          </div>
          <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1">
            {data.items.map((item) => {
              const left = Math.max(0, item.max - item.used);
              return (
                <div key={item.key} className="contents">
                  <dt>{item.label}</dt>
                  <dd
                    className={
                      left === 0
                        ? "text-right text-destructive tabular-nums"
                        : "text-right text-muted-foreground tabular-nums"
                    }
                  >
                    {left} of {item.max} left
                  </dd>
                </div>
              );
            })}
          </dl>
          <p className="text-muted-foreground">
            Counts free up 24 hours after each use; the budget resets at midnight UTC.
          </p>
        </>
      )}
      {hint && <p className="text-muted-foreground">{hint}</p>}
    </DropdownMenuItem>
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
