import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Geist, Geist_Mono } from "next/font/google";

import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";

import "./globals.css";

const geistSans = Geist({
  variable: "--font-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "LaptopLM",
  description: "A NotebookLM-style research notebook.",
};

// Not `LayoutProps<"/">`: that type is generated into .next/, so `bun check` would
// fail in a fresh checkout before the first `next dev` or `next build`.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // next-themes sets the theme class on <html> before hydration.
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <body className="flex min-h-full flex-col">
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
          <TooltipProvider>{children}</TooltipProvider>
          {/* Top center: at the bottom right a toast covered the chat's Send button
              (issue #4); the header's middle holds nothing a toast's few seconds block. */}
          <Toaster position="top-center" />
        </ThemeProvider>
      </body>
    </html>
  );
}
