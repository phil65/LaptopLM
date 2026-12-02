import { describe, expect, test } from "bun:test";

import { formatTimestamp, parseTimestamp, validSeconds } from "./timestamps";
import { youtubeVideoId, youtubeWatchUrl } from "./youtube";

describe("formatTimestamp", () => {
  test("minutes and seconds under an hour, hours from one on", () => {
    expect(formatTimestamp(0)).toBe("0:00");
    expect(formatTimestamp(5.9)).toBe("0:05");
    expect(formatTimestamp(754)).toBe("12:34");
    expect(formatTimestamp(3600)).toBe("1:00:00");
    expect(formatTimestamp(3723)).toBe("1:02:03");
  });

  test("a broken value reads as the start", () => {
    expect(formatTimestamp(-3)).toBe("0:00");
    expect(formatTimestamp(Number.NaN)).toBe("0:00");
  });
});

describe("parseTimestamp", () => {
  test("m:ss, mm:ss, h:mm:ss, a fraction dropped", () => {
    expect(parseTimestamp("0:05")).toBe(5);
    expect(parseTimestamp("12:34")).toBe(754);
    expect(parseTimestamp(" 1:02:03 ")).toBe(3723);
    expect(parseTimestamp("75:00")).toBe(4500);
    expect(parseTimestamp("00:07.250")).toBe(7);
  });

  test("anything else is null", () => {
    for (const text of [
      "",
      "5",
      "1:5",
      "1:60",
      "1:60:00",
      "a:bc",
      "12:34pm",
      "99:59:59",
    ]) {
      expect(parseTimestamp(text)).toBeNull();
    }
  });
});

test("validSeconds takes whole seconds in range", () => {
  expect(validSeconds(0)).toBe(0);
  expect(validSeconds(754)).toBe(754);
  expect(validSeconds(1.5)).toBeNull();
  expect(validSeconds(-1)).toBeNull();
  expect(validSeconds("12")).toBeNull();
  expect(validSeconds(10 * 3600 + 1)).toBeNull();
});

describe("youtubeVideoId", () => {
  const id = "dQw4w9WgXcQ";
  test.each([
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}&t=42s`,
    `https://m.youtube.com/watch?feature=share&v=${id}`,
    `https://music.youtube.com/watch?v=${id}&list=RD`,
    `http://www.youtube.com/watch?v=${id}#t=1m`,
    `https://youtu.be/${id}`,
    `https://youtu.be/${id}?t=754`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}?si=abc`,
    `https://www.youtube.com/embed/${id}?start=10`,
    `https://www.youtube-nocookie.com/embed/${id}`,
    ` https://WWW.YouTube.com/watch?v=${id} `,
  ])("%s", (url) => {
    expect(youtubeVideoId(url)).toBe(id);
  });

  test.each([
    "https://www.youtube.com/",
    "https://www.youtube.com/@channel",
    "https://www.youtube.com/playlist?list=PL123",
    `https://www.youtube.com/watch?v=${id}x`,
    "https://www.youtube.com/watch?v=short",
    `https://youtu.be/${id}/extra`,
    `https://notyoutube.com/watch?v=${id}`,
    `https://www.youtube.com.evil.example/watch?v=${id}`,
    `https://user@www.youtube.com/watch?v=${id}`,
    `https://www.youtube.com:8443/watch?v=${id}`,
    `ftp://www.youtube.com/watch?v=${id}`,
    "not a url",
  ])("not a video: %s", (url) => {
    expect(youtubeVideoId(url)).toBeNull();
  });
});

test("youtubeWatchUrl links the video, at a time when given", () => {
  expect(youtubeWatchUrl("dQw4w9WgXcQ")).toBe(
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  );
  expect(youtubeWatchUrl("dQw4w9WgXcQ", 754)).toBe(
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=754s",
  );
  expect(youtubeWatchUrl("dQw4w9WgXcQ", 0)).toBe(
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=0s",
  );
});
