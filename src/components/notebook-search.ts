// The home page's notebook search: by title, ignoring case and accents ("cafe" finds
// "Café"), each word anywhere in it. No server code.

function fold(text: string): string {
  return text.normalize("NFKD").replaceAll(/\p{M}/gu, "").toLocaleLowerCase("en");
}

/** Whether the title has every word of the query in it. An empty query matches. */
export function matchesTitle(title: string, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const folded = fold(title);
  return words.every((word) => folded.includes(word));
}
