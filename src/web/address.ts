// Which addresses web pages may be loaded from. Pages chosen by a model must
// not be able to reach this computer or the devices on the home network.
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) blocked.addSubnet(network, bits, "ipv4");
// Ranges that wrap an IPv4 address or are only for examples.
for (const [network, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16]] as const) blocked.addSubnet(network, bits, "ipv6");
const ordinary = new BlockList();
ordinary.addSubnet("2000::", 3, "ipv6");

export function isPublicIp(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !blocked.check(address, "ipv4");
  return kind === 6 && ordinary.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

/** Looks a name up. Must give the answer that the browser itself will use. */
export type Resolve = (host: string) => Promise<string[]>;

export async function isPublicUrl(url: string, resolve: Resolve): Promise<boolean> {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  if (!/^(https?|wss?):$/.test(protocol)) return false;
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPublicIp(host);
  const addresses = await resolve(host).catch(() => []);
  return addresses.length > 0 && addresses.every(isPublicIp);
}
