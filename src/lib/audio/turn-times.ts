// Where each transcript turn starts in the MP3, for "click a line to hear it". The job
// doesn't record times: the parts are spoken by TTS whole, and nothing says where in a
// part a turn begins. So they're derived: each turn's share of the audio is its share of
// the transcript's characters (speech runs at a roughly even pace), which lands within a
// few seconds of the turn, close enough to find it. No server code: the viewer runs it.

/** Each turn's start in seconds, in the transcript's order. */
export function turnStarts(
  transcript: readonly { text: string }[],
  durationSeconds: number,
): number[] {
  const lengths = transcript.map((turn) => [...turn.text].length);
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (total === 0 || !(durationSeconds > 0)) return transcript.map(() => 0);
  let before = 0;
  return lengths.map((length) => {
    const start = (before / total) * durationSeconds;
    before += length;
    return start;
  });
}
