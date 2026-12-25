import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * Members of a project choose where alerts go, and the server sends them. Without a check, "where" could be the
 * metadata service of the cloud, the admin page of a router or a database next to this server.
 *
 * The ranges are the ones that the IANA registries list as not reachable from everywhere. For version 6 it is the
 * other way around: only what is assigned for global use is allowed, except for the parts that lead back to
 * version 4 or are reserved.
 */
const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) blocked.addSubnet(network, prefix, "ipv6");
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !blocked.check(address, "ipv4");
  if (version === 6) return !address.includes("%") && global6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  return false;
}

export class ForbiddenAddress extends Error {
  constructor(host: string) {
    super(`${host} is an internal address`);
  }
}

/** Reads a webhook address and refuses what can never be right. Whether the name leads outside is checked when sending. */
export function parseTarget(text: string, allowedHosts: ReadonlySet<string>): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("That is not a web address.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("The address has to begin with https:// or http://.");
  if (url.username || url.password) throw new Error("The address must not contain a password.");
  const host = hostOf(url);
  // The URL parser has already turned forms such as 0x7f.1 into ordinary addresses.
  if (isIP(host) !== 0 && !isPublicAddress(host) && !allowedHosts.has(host)) throw new ForbiddenAddress(host);
  return url;
}

export const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, "").toLowerCase();

/**
 * A lookup for `http.request` that only returns addresses outside. The connection goes to exactly the address that
 * was checked, so a name that changes its answer between a check and the connection gains nothing.
 */
export function publicLookup(allowedHosts: ReadonlySet<string>, resolve: typeof lookup = lookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { family: options.family, hints: options.hints, all: true }, (error, addresses) => {
      if (error) {
        callback(error, "", 0);
        return;
      }
      // One forbidden address among allowed ones is already suspicious.
      const forbidden = !allowedHosts.has(hostname.toLowerCase()) && !addresses.every(({ address }) => isPublicAddress(address));
      const [first] = addresses;
      if (forbidden || !first) callback(new ForbiddenAddress(hostname), "", 0);
      else if (options.all) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };
}
