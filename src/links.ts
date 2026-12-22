const LOCAL_SUFFIXES = ['.localhost', '.localdomain', '.local', '.internal', '.lan', '.home', '.home.arpa', '.intranet', '.corp', '.test', '.example', '.invalid', '.svc'];

function ipv4(host: string): number[] | undefined {
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return undefined;
  const octets = parts.map(Number);
  return octets.every((o) => o <= 255) ? octets : undefined;
}

function privateV4([a, b, c]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 88 && c === 99) ||
    a >= 224
  );
}

function ipv6Groups(host: string): number[] | undefined {
  let h = host.toLowerCase();
  const v4tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (v4tail) {
    const v4 = ipv4(v4tail[1]);
    if (v4 == null) return undefined;
    h = `${h.slice(0, -v4tail[1].length)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...Array(fill).fill('0'), ...tail].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => Number.isFinite(g)) ? groups : undefined;
}

function v4Of(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function privateV6(host: string): boolean {
  const g = ipv6Groups(host);
  if (g == null) return true;
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeros(8)) return true;
  if (zeros(7) && g[7] === 1) return true;
  if (zeros(5) && g[5] === 0xffff) return privateV4(v4Of(g[6], g[7]));
  if (zeros(4) && g[4] === 0xffff && g[5] === 0) return true;
  if (g[0] === 0x100 && g.slice(1, 4).every((x) => x === 0)) return true;
  if (zeros(6)) return privateV4(v4Of(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return privateV4(v4Of(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
  if (g[0] === 0x2002) return privateV4(v4Of(g[1], g[2]));
  if (g[0] === 0x2001 && g[1] === 0) return true;
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true;
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true;
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0020) return true;
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) return true;
  if ((g[0] & 0xfff0) === 0x3ff0) return true;
  if (g[0] === 0x5f00) return true;
  const first = g[0];
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00;
}

export function localLink(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (host === '' || host === 'localhost') return true;
  if (host.includes(':')) return privateV6(host);
  const v4 = ipv4(host);
  if (v4 != null) return privateV4(v4);
  if (!host.includes('.')) return true;
  return LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export function privateAddress(address: string): boolean {
  const host = address.replace(/^\[|\]$/g, '').toLowerCase();
  if (host.includes(':')) return privateV6(host.replace(/%.*$/, ''));
  const v4 = ipv4(host);
  return v4 == null || privateV4(v4);
}

type Lookup = (host: string, options: { all: true; verbatim: true }) => Promise<Array<{ address: string }>>;

function dnsLookup(): Lookup | undefined {
  const get = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule;
  const dns = typeof get === 'function' ? (get('node:dns') as { promises?: { lookup?: Lookup } } | undefined) : undefined;
  return dns?.promises?.lookup;
}

export class LinkLookupUnavailable extends Error {}

export async function pointsInside(url: URL): Promise<boolean> {
  if (localLink(url)) return true;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (host.includes(':') || ipv4(host) != null) return false;
  const lookup = dnsLookup();
  if (lookup == null) throw new LinkLookupUnavailable();
  const addresses = await lookup(host, { all: true, verbatim: true });
  return addresses.length === 0 || addresses.some((a) => privateAddress(a.address));
}

export async function resolvesInside(url: URL): Promise<boolean> {
  try {
    return await pointsInside(url);
  } catch {
    return false;
  }
}
