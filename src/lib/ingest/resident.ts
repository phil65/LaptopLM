import "server-only";

import { readFileSync } from "node:fs";

/** A process's resident memory in bytes, from /proc; null when it's gone or not Linux. */
export function residentBytes(pid: number): number | null {
  try {
    const match = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    // Gone already, or no /proc (not Linux): the timeout still bounds it.
    return null;
  }
}
