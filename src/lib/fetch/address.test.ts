import { describe, expect, test } from "bun:test";

import { blockedRange, isLocalHost, isPublicAddress } from "./address";

describe("blockedRange", () => {
  // The first and last address of each range, so a prefix that's off by one shows.
  const blocked: [string, string][] = [
    ["0.0.0.0", "this network"],
    ["0.255.255.255", "this network"],
    ["10.0.0.0", "private"],
    ["10.255.255.255", "private"],
    ["100.64.0.0", "shared address space (CGNAT)"],
    ["100.127.255.255", "shared address space (CGNAT)"],
    ["127.0.0.1", "loopback"],
    ["127.255.255.254", "loopback"],
    ["169.254.169.254", "link-local"],
    ["169.254.0.0", "link-local"],
    ["172.16.0.0", "private"],
    ["172.17.0.1", "private"], // Docker's default bridge
    ["172.31.255.255", "private"],
    ["192.0.0.8", "IETF protocol assignments"],
    ["192.0.2.1", "documentation"],
    ["192.88.99.1", "6to4 relay anycast"],
    ["192.168.0.1", "private"],
    ["192.168.255.255", "private"],
    ["198.18.0.0", "benchmarking"],
    ["198.19.255.255", "benchmarking"],
    ["198.51.100.7", "documentation"],
    ["203.0.113.255", "documentation"],
    ["224.0.0.1", "multicast"],
    ["239.255.255.255", "multicast"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "reserved"],
    ["::", "unspecified"],
    ["::1", "loopback"],
    ["0:0:0:0:0:0:0:1", "loopback"],
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:7f00:1", "loopback"],
    ["::ffff:169.254.169.254", "link-local"],
    ["::ffff:10.1.2.3", "private"],
    ["::ffff:0.0.0.0", "this network"],
    ["64:ff9b::7f00:1", "NAT64"],
    ["64:ff9b::8.8.8.8", "NAT64"],
    ["64:ff9b:1::1", "NAT64 (local use)"],
    ["fc00::1", "unique local (ULA)"],
    ["fd12:3456:789a::1", "unique local (ULA)"],
    ["fe80::1", "link-local"],
    ["febf:ffff::1", "link-local"],
    ["ff02::1", "multicast"],
    ["2001::1", "IETF protocol assignments"], // Teredo
    ["2001:1ff:ffff::1", "IETF protocol assignments"],
    ["2001:db8::1", "documentation"],
    ["2002:7f00:1::1", "6to4"],
    ["3fff::1", "documentation"],
    ["::127.0.0.1", "not global unicast"], // IPv4-compatible (deprecated)
    ["::ffff:0:7f00:1", "not global unicast"], // IPv4-translated
    ["100::1", "not global unicast"], // discard-only
    ["fec0::1", "not global unicast"], // site-local (deprecated)
    ["4000::1", "not global unicast"],
    ["5f00::1", "not global unicast"], // SRv6
  ];
  test.each(blocked)("%s is blocked (%s)", (address, name) => {
    expect(blockedRange(address)).toBe(name);
    expect(isPublicAddress(address)).toBe(false);
  });

  const allowed = [
    "1.1.1.1",
    "8.8.8.8",
    "9.255.255.255", // just below 10/8
    "11.0.0.0", // just above
    "100.63.255.255",
    "100.128.0.0",
    "126.255.255.255",
    "128.0.0.0",
    "169.253.255.255",
    "169.255.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.0.1.0",
    "192.167.255.255",
    "192.169.0.0",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
    "::ffff:8.8.8.8",
    "::ffff:808:808",
    "2001:200::1", // just after 2001::/23
    "2001:4860:4860::8888",
    "2003::1",
    "2606:4700:4700::1111",
    "2a00:1450:4001::200e",
    "3ffe:ffff::1",
  ];
  test.each(allowed)("%s is allowed", (address) => {
    expect(blockedRange(address)).toBeNull();
    expect(isPublicAddress(address)).toBe(true);
  });

  test.each([
    "",
    "localhost",
    "example.com",
    "1.2.3",
    "01.2.3.4",
    "256.1.1.1",
    "fe80::1%eth0",
    "2001:4860:4860::8888%1",
    "[::1]",
    "1::2::3",
  ])("%p is not an address and refused", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe("isLocalHost: refused when a URL is added (exploration F13)", () => {
  test("localhost and private or loopback IP literals", () => {
    for (const host of [
      "localhost",
      "LOCALHOST.",
      "printer.localhost",
      "127.0.0.1",
      "10.0.0.8",
      "192.168.1.1",
      "[::1]",
      "[fd00::1]",
      "169.254.169.254",
    ]) {
      expect(isLocalHost(host)).toBe(true);
    }
  });

  test("public names and addresses: left to the fetch, which checks what they resolve to", () => {
    for (const host of [
      "example.com",
      "localhost.example.com",
      "93.184.216.34",
      "[2606:4700::1111]",
    ]) {
      expect(isLocalHost(host)).toBe(false);
    }
  });
});
