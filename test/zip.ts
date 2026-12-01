import { crc32, deflateRawSync } from "node:zlib";

// A minimal ZIP writer, for archives real tools won't make: the sniffing tests
// (src/lib/sniff.test.ts) and the upload tests (src/lib/sources/files.test.ts).

const encoder = new TextEncoder();

export type Entry = {
  // Bytes for a name that isn't UTF-8 (CP437, as without flag bit 11).
  name: string | Uint8Array;
  data?: string | Uint8Array;
  // Deflate unless stored (0) or something else.
  method?: number;
  // The bytes stored for the entry, instead of the compressed data.
  compressed?: Uint8Array;
  // What the directory claims; by default the data's length and CRC-32.
  size?: number;
  crc?: number;
  flags?: number;
  // The central header's extra field.
  extra?: number[];
  // Where the directory says the local header is, instead of where it is.
  headerOffset?: number;
  // The local header's method, if it should disagree with the directory.
  localMethod?: number;
};

export type ZipOptions = {
  // The end record's entry count, if it should lie.
  declaredEntries?: number;
  // A ZIP64 locator before the end record, or only the end record's ZIP64 markers.
  zip64?: "locator" | "markers";
  // Bytes in front of the archive, and after it.
  prefix?: Uint8Array;
  trailing?: Uint8Array;
  comment?: string;
  // The end record's comment length, if it should disagree with the comment.
  commentLength?: number;
};

export function u16(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

export function u32(value: number): number[] {
  return [
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ];
}

function append(out: number[], data: ArrayLike<number>): void {
  // Not spread: a large entry would overflow the call's arguments.
  for (let index = 0; index < data.length; index++) out.push(data[index]!);
}

export function zip(entries: Entry[], options: ZipOptions = {}): Uint8Array {
  const out: number[] = [];
  append(out, options.prefix ?? []);
  const base = out.length;
  const central: number[] = [];
  for (const entry of entries) {
    const name = typeof entry.name === "string" ? encoder.encode(entry.name) : entry.name;
    const data =
      typeof entry.data === "string"
        ? encoder.encode(entry.data)
        : (entry.data ?? new Uint8Array());
    const method = entry.method ?? 8;
    const stored = entry.compressed ?? (method === 8 ? deflateRawSync(data) : data);
    const size = entry.size ?? data.length;
    const crc = entry.crc ?? crc32(data);
    const extra = entry.extra ?? [];
    const offset = out.length - base;
    // Local file header (APPNOTE.TXT 4.3.7).
    append(out, [
      ...u32(0x04034b50),
      ...u16(20),
      ...u16(entry.flags ?? 0),
      ...u16(entry.localMethod ?? method),
      ...u32(0),
      ...u32(crc),
      ...u32(stored.length),
      ...u32(size),
      ...u16(name.length),
      ...u16(0),
    ]);
    append(out, name);
    append(out, stored);
    // Central directory header (4.3.12).
    append(central, [
      ...u32(0x02014b50),
      ...u16(20),
      ...u16(20),
      ...u16(entry.flags ?? 0),
      ...u16(method),
      ...u32(0),
      ...u32(crc),
      ...u32(stored.length),
      ...u32(size),
      ...u16(name.length),
      ...u16(extra.length),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u32(0),
      ...u32(entry.headerOffset ?? offset),
    ]);
    append(central, name);
    append(central, extra);
  }
  const directoryOffset = out.length - base;
  append(out, central);
  const count = options.declaredEntries ?? entries.length;
  if (options.zip64 === "locator") {
    // ZIP64 end of central directory locator (4.3.15).
    append(out, [...u32(0x07064b50), ...u32(0), ...u32(0), ...u32(0), ...u32(1)]);
  }
  const markers = options.zip64 === "markers";
  const comment = encoder.encode(options.comment ?? "");
  // End of central directory record (4.3.16).
  append(out, [
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(markers ? 0xffff : count),
    ...u16(markers ? 0xffff : count),
    ...u32(central.length),
    ...u32(markers ? 0xffffffff : directoryOffset),
    ...u16(options.commentLength ?? comment.length),
  ]);
  append(out, comment);
  append(out, options.trailing ?? []);
  return new Uint8Array(out);
}

export const DOCX: Entry[] = [
  { name: "[Content_Types].xml", data: "<Types/>" },
  { name: "_rels/.rels", data: "<Relationships/>" },
  { name: "word/document.xml", data: "<w:document/>" },
];

// An entry of zeros: tiny compressed, `size` bytes inflated, with honest size and CRC.
export function bomb(name: string, size: number): Entry {
  const zeros = new Uint8Array(size);
  return { name, compressed: deflateRawSync(zeros), size, crc: crc32(zeros) };
}
