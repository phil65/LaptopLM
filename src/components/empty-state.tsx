import { cn } from "cn";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

// What a place shows before there's anything in it (home, the sources, the chat, the
// studio): one look everywhere, NotebookLM's (a quiet line icon, a one-line title, grey
// help text, the way to fill it).

export function EmptyState({
  icon: Icon,
  title,
  titleAs: Title = "p",
  children,
  action,
  className,
}: {
  icon: LucideIcon;
  title: string;
  titleAs?: "h2" | "h3" | "p";
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn("flex flex-col items-center gap-2 px-6 py-8 text-center", className)}
    >
      <span
        className="mb-1 flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground"
        aria-hidden
      >
        <Icon className="size-6" strokeWidth={1.5} />
      </span>
      <Title className="text-base font-medium">{title}</Title>
      {children && (
        <div className="max-w-xs text-sm text-balance text-muted-foreground">
          {children}
        </div>
      )}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
