import { isIPv4, isIPv6 } from "node:net";

// Which addresses a URL fetch may connect to. The worker sits next to internal services
// (Postgres, docler, Rustrak), and the URLs come from any user: only public unicast
// addresses pass.
//
// Docker: the default bridge (172.17.0.0/16) and the pools compose takes its networks
// from by default (172.16.0.0/12 and 192.168.0.0/16) lie inside the private ranges below.
// A daemon configured with other `default-address-pools` would need them added here.

// Addresses as bytes: 4 for IPv4, 16 for IPv6.
type Range = { name: string; network: number[]; prefix: number };

function range(name: string, cidr: string): Range {
  const [address = "", prefix = ""] = cidr.split("/");
  const network = isIPv4(address) ? parseIPv4(address) : parseIPv6(address);
  if (network === null) throw new Error(`Invalid range ${cidr}`);
  return { name, network, prefix: Number(prefix) };
}

// IANA's special-purpose registry, everything not globally reachable.
const IPV4_BLOCKED = [
  range("this network", "0.0.0.0/8"),
  range("private", "10.0.0.0/8"),
  range("shared address space (CGNAT)", "100.64.0.0/10"),
  range("loopback", "127.0.0.0/8"),
  range("link-local", "169.254.0.0/16"),
  range("private", "172.16.0.0/12"),
  range("IETF protocol assignments", "192.0.0.0/24"),
  range("documentation", "192.0.2.0/24"),
  range("6to4 relay anycast", "192.88.99.0/24"),
  range("private", "192.168.0.0/16"),
  range("benchmarking", "198.18.0.0/15"),
  range("documentation", "198.51.100.0/24"),
  range("documentation", "203.0.113.0/24"),
  range("multicast", "224.0.0.0/4"),
  range("reserved", "240.0.0.0/4"),
];

// IPv6 is an allowlist first: only global unicast (2000::/3) can be public, which already
// excludes ::, ::1, IPv4-compatible and -translated addresses, 64:ff9b::/96 (NAT64),
// 100::/64 (discard), fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 and ff00::/8
// (multicast). These are named for clearer refusals; the ranges inside 2000::/3 that
// aren't public follow.
const IPV6_NAMED = [
  range("unspecified", "::/128"),
  range("loopback", "::1/128"),
  range("NAT64", "64:ff9b::/96"),
  range("NAT64 (local use)", "64:ff9b:1::/48"),
  range("unique local (ULA)", "fc00::/7"),
  range("link-local", "fe80::/10"),
  range("multicast", "ff00::/8"),
];
const IPV6_GLOBAL_UNICAST = range("global unicast", "2000::/3");
const IPV6_BLOCKED = [
  // Teredo (2001::/32), benchmarking, ORCHID and other protocol assignments.
  range("IETF protocol assignments", "2001::/23"),
  range("documentation", "2001:db8::/32"),
  // Tunnels to an IPv4 address embedded in the IPv6 one, which could be a private one.
  range("6to4", "2002::/16"),
  range("documentation", "3fff::/20"),
];
const IPV4_MAPPED = range("IPv4-mapped", "::ffff:0:0/96");

function contains(block: Range, address: number[]): boolean {
  if (address.length !== block.network.length) return false;
  const whole = Math.floor(block.prefix / 8);
  for (let index = 0; index < whole; index++) {
    if (address[index] !== block.network[index]) return false;
  }
  const rest = block.prefix % 8;
  if (rest === 0) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return ((address[whole] ?? 0) & mask) === ((block.network[whole] ?? 0) & mask);
}

function parseIPv4(address: string): number[] | null {
  if (!isIPv4(address)) return null;
  return address.split(".").map(Number);
}

function parseIPv6(address: string): number[] | null {
  // A zone (fe80::1%eth0) only goes with link-local addresses: refused like them.
  if (address.includes("%") || !isIPv6(address)) return null;
  let text = address;
  // A dotted IPv4 tail (::ffff:127.0.0.1) becomes the last two groups.
  const lastColon = text.lastIndexOf(":");
  const v4 = parseIPv4(text.slice(lastColon + 1));
  if (v4 !== null) {
    const [a = 0, b = 0, c = 0, d = 0] = v4;
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", rest] = text.split("::");
  const front = head === "" ? [] : head.split(":");
  const back = rest === undefined || rest === "" ? [] : rest.split(":");
  const missing = 8 - front.length - back.length;
  if (missing < 0 || (rest === undefined && missing !== 0)) return null;
  const groups = [...front, ...Array<string>(missing).fill("0"), ...back];
  return groups.flatMap((group) => {
    const value = Number.parseInt(group, 16);
    return [value >> 8, value & 0xff];
  });
}

// Why an address is refused, or null when it may be connected to. Anything that doesn't
// parse as a plain IPv4 or IPv6 address is refused.
export function blockedRange(address: string): string | null {
  const v4 = parseIPv4(address);
  if (v4 !== null) {
    return IPV4_BLOCKED.find((block) => contains(block, v4))?.name ?? null;
  }
  const v6 = parseIPv6(address);
  if (v6 === null) return "not an IP address";
  // An IPv4 address in IPv6 clothing is checked as what it is.
  if (contains(IPV4_MAPPED, v6)) {
    const embedded = v6.slice(12);
    return IPV4_BLOCKED.find((block) => contains(block, embedded))?.name ?? null;
  }
  const named = IPV6_NAMED.find((block) => contains(block, v6));
  if (named) return named.name;
  if (!contains(IPV6_GLOBAL_UNICAST, v6)) return "not global unicast";
  return IPV6_BLOCKED.find((block) => contains(block, v6))?.name ?? null;
}

export function isPublicAddress(address: string): boolean {
  return blockedRange(address) === null;
}

/** localhost, or an IP literal outside the public unicast ranges. */
export function isLocalHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replaceAll(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  return (isIPv4(host) || isIPv6(host)) && !isPublicAddress(host);
}
