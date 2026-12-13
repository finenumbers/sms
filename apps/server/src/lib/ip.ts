import net from 'node:net';

function ipv4FromHextets(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Expands any valid IPv6 literal (including compressed :: and trailing dotted IPv4)
 * into 8 unsigned 16-bit hextets, or returns null if malformed.
 */
function expandIpv6ToHextets(ip: string): number[] | null {
  const withoutZone = ip.includes('%') ? ip.slice(0, ip.indexOf('%')) : ip;
  if (!withoutZone) return null;

  let working = withoutZone;
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254)
  if (working.includes('.')) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4Part = working.slice(lastColon + 1);
    if (net.isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(':');
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseGroups(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(halves[0]);
  const right = parseGroups(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * Returns true for loopback, private (RFC1918), CGNAT, link-local/cloud-metadata,
 * documentation, multicast/reserved, ULA, NAT64/6to4/IPv4-mapped/translated private addresses.
 * Non-IP input is treated as unsafe (true).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b, c] = parts;
    if (a === 0) return true; // 0.0.0.0/8 unspecified
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
    if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  if (family === 6) {
    const h = expandIpv6ToHextets(ip);
    if (!h) return true;

    const firstFiveZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;

    // ::/96 (unspecified ::, loopback ::1, and deprecated IPv4-compatible ::a.b.c.d)
    if (firstFiveZero && h[5] === 0) return true;

    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (firstFiveZero && h[5] === 0xffff) {
      return isPrivateOrReservedIp(ipv4FromHextets(h[6], h[7]));
    }

    // ::ffff:0:0:0/96 (IPv4-translated, RFC 2765)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return isPrivateOrReservedIp(ipv4FromHextets(h[6], h[7]));
    }

    // 64:ff9b::/96 (NAT64 well-known prefix, RFC 6052)
    if (
      h[0] === 0x0064 &&
      h[1] === 0xff9b &&
      h[2] === 0 &&
      h[3] === 0 &&
      h[4] === 0 &&
      h[5] === 0
    ) {
      return isPrivateOrReservedIp(ipv4FromHextets(h[6], h[7]));
    }

    // 64:ff9b:1::/48 (NAT64 local-use prefix, RFC 8215)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;

    // 100::/64 (Discard-Only, RFC 6666)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;

    // 2001:db8::/32 (Documentation)
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true;

    // 2001::/32 (Teredo) and 2001:10::/28, 2001:20::/28 (ORCHID)
    if (h[0] === 0x2001 && (h[1] === 0x0000 || (h[1] & 0xfff0) === 0x0010 || (h[1] & 0xfff0) === 0x0020)) {
      return true;
    }

    // 2002::/16 (6to4 embeds IPv4 in h[1], h[2])
    if (h[0] === 0x2002) {
      return isPrivateOrReservedIp(ipv4FromHextets(h[1], h[2]));
    }

    // fc00::/7 (Unique Local Address)
    if ((h[0] & 0xfe00) === 0xfc00) return true;

    // fe80::/10 (Link-Local)
    if ((h[0] & 0xffc0) === 0xfe80) return true;

    // fec0::/10 (Deprecated Site-Local)
    if ((h[0] & 0xffc0) === 0xfec0) return true;

    // ff00::/8 (Multicast)
    if ((h[0] & 0xff00) === 0xff00) return true;

    return false;
  }

  return true;
}
