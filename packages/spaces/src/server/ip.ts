/**
 * The key a client's address is counted under. IPv4 as it is; IPv6 by its /64, since one connection
 * usually has a whole /64 to pick addresses from (2^64 "clients" otherwise).
 */
export function ipKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  // An IPv4 address written as IPv6 (::ffff:192.0.2.1) is that IPv4 address.
  const v4 = ip.match(/:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) return v4[1]!;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups
    .slice(0, 4)
    .map((g) => (parseInt(g, 16) || 0).toString(16))
    .join(":") + "::/64";
}

/**
 * Whether the client is this machine: a dev server (`wrangler dev`, `vite dev`) says so for requests
 * from the same machine. Behind Cloudflare a client never has one of these.
 */
export function isLoopback(key: string): boolean {
  return /^127\./.test(key) || key === "0:0:0:0::/64" || key === "::1";
}
