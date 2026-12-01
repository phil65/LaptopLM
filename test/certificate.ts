import { generateKeyPairSync, sign } from "node:crypto";

// A self-signed TLS certificate for tests, built here (a little DER) so the suite needs
// no openssl binary: an ECDSA P-256 key, the name as CN and subjectAltName, CA:true so
// the certificate can be its own trust anchor (passed as `ca`), valid for a day.

function length(size: number): number[] {
  if (size < 0x80) return [size];
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, ...contents: Uint8Array[]): Uint8Array {
  const body = Buffer.concat(contents);
  return Buffer.concat([Uint8Array.from([tag, ...length(body.length)]), body]);
}

const sequence = (...contents: Uint8Array[]) => der(0x30, ...contents);
const set = (...contents: Uint8Array[]) => der(0x31, ...contents);
const bytes = (...values: number[]) => Uint8Array.from(values);
const text = (value: string) => new TextEncoder().encode(value);

function oid(dotted: string): Uint8Array {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const encoded = [40 * first + second];
  for (const part of rest) {
    const groups = [part & 0x7f];
    for (let value = part >> 7; value > 0; value >>= 7)
      groups.unshift(0x80 | (value & 0x7f));
    encoded.push(...groups);
  }
  return der(0x06, bytes(...encoded));
}

function utcTime(date: Date): Uint8Array {
  const iso = date.toISOString(); // 2026-12-01T19:20:41.000Z
  const compact = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return der(0x17, text(compact));
}

const ECDSA_SHA256 = sequence(oid("1.2.840.10045.4.3.2"));

export function selfSignedCertificate(name: string): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const distinguished = sequence(set(sequence(oid("2.5.4.3"), der(0x0c, text(name)))));
  const now = Date.now();
  const extensions = sequence(
    sequence(oid("2.5.29.17"), der(0x04, sequence(der(0x82, text(name))))),
    sequence(
      oid("2.5.29.19"),
      der(0x01, bytes(0xff)),
      der(0x04, sequence(der(0x01, bytes(0xff)))),
    ),
  );
  const tbs = sequence(
    der(0xa0, der(0x02, bytes(2))), // v3
    der(
      0x02,
      bytes(0x01, ...Array.from({ length: 7 }, () => Math.floor(Math.random() * 256))),
    ),
    ECDSA_SHA256,
    distinguished,
    sequence(utcTime(new Date(now - 60_000)), utcTime(new Date(now + 86_400_000))),
    distinguished,
    new Uint8Array(publicKey.export({ type: "spki", format: "der" })),
    der(0xa3, extensions),
  );
  const signature = sign("sha256", tbs, privateKey);
  const certificate = sequence(tbs, ECDSA_SHA256, der(0x03, bytes(0), signature));
  const base64 = Buffer.from(certificate)
    .toString("base64")
    .replaceAll(/(.{64})/g, "$1\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${base64.trimEnd()}\n-----END CERTIFICATE-----\n`,
  };
}
