// The audio player's playback speeds, remembered per browser (localStorage): a podcast
// listened at 1.5× is listened at 1.5× the next time too.

export const SPEEDS = [1, 1.25, 1.5, 2] as const;
export type Speed = (typeof SPEEDS)[number];

export const SPEED_KEY = "laptoplm:audio-speed";

/** A stored value as a speed: one of SPEEDS, else 1. */
export function parseSpeed(stored: string | null): Speed {
  const value = Number(stored);
  return SPEEDS.find((speed) => speed === value) ?? 1;
}

export function speedLabel(speed: Speed): string {
  return `${speed}×`;
}

// Set in this tab: storage events only reach the other tabs.
const CHANGED = "laptoplm:audio-speed";
// The speed as last chosen here or in another tab; null until then (storage is read). It
// wins over storage, which may refuse a write and keep an older value (review #3).
let chosen: Speed | null = null;

export function storeSpeed(speed: Speed): void {
  chosen = speed;
  try {
    window.localStorage.setItem(SPEED_KEY, String(speed));
  } catch {
    // Not remembered, still applied (`chosen`).
  }
  window.dispatchEvent(new Event(CHANGED));
}

/** For useSyncExternalStore: the speed, from storage, following other tabs too. */
export function subscribeSpeed(onChange: () => void): () => void {
  // Another tab's choice, its removal, or the storage cleared (key null).
  const onStorage = (event: StorageEvent) => {
    if (event.key !== SPEED_KEY && event.key !== null) return;
    chosen = event.key === null ? null : parseSpeed(event.newValue);
    onChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGED, onChange);
  };
}

export function speedSnapshot(): Speed {
  if (chosen !== null) return chosen;
  try {
    return parseSpeed(window.localStorage.getItem(SPEED_KEY));
  } catch {
    return 1;
  }
}
