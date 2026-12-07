import type { Context, MiddlewareHandler } from 'hono';
import { isIPv4, isIPv6 } from 'node:net';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import type { LocalConfig } from '@planestro/shared';

/** Where the server listens: `--host` when given, else every interface with `lan_access` (#255), else loopback. */
export function bindHost(flag: string | undefined, local: Pick<LocalConfig, 'lan_access'>): string {
  return flag ?? (local.lan_access ? '0.0.0.0' : '127.0.0.1');
}

/**
 * Loopback, RFC 1918, link-local and IPv6 ULA (#255): where a phone on the same Wi-Fi comes from. There is
 * no login (#221), so with `lan_access` this is the lock: a port-forward or a public address is refused.
 */
export function isLanAddress(address: string): boolean {
  let a = address.trim().toLowerCase().replace(/%.*$/, '');
  if (a.startsWith('::ffff:') && isIPv4(a.slice(7))) a = a.slice(7);
  if (isIPv4(a)) {
    const [x, y] = a.split('.').map(Number);
    // 100.64.0.0/10 is carrier-grade NAT, which is where Tailscale hands out addresses (SECURITY.md recommends it).
    return x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127);
  }
  if (!isIPv6(a)) return false;
  if (a === '::1') return true;
  const first = a.startsWith('::') ? 0 : parseInt(a.split(':')[0], 16);
  return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
}

/** A bind that only this machine can reach. Anything else answers only the local network (`lanOnly`), whatever lan_access says. */
export function isLoopbackBind(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === 'localhost' || h === '::1' || h.startsWith('127.');
}

/** Why a link to this URL would get a 403 from the guard, or undefined when the guard lets its Host in. */
export function linkRefusal(url: string, hosts: HostList): string | undefined {
  let name: string;
  try { name = hostnameOf(new URL(url).host); } catch { return `${url} is not a URL`; }
  return hosts.has(name) ? undefined : `${name} is not one of this machine's names, so a link to ${url} gets a 403: add it to allowed_hosts in planestro.local.yml, or change notifications.base_url`;
}

/** Headers a proxy adds when it relays a request: their presence means the request came from somewhere else. */
export const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'tailscale-user-login', 'tailscale-user-name', 'via'] as const;

/**
 * A request from this machine: a loopback peer, or an in-process one with no socket, carrying no proxy's forwarding header. What a setting
 * runs (a command, a program, an MCP server) is changed only from here, never from a phone on the LAN.
 */
export function fromThisMachine(c: Context): boolean {
  // A proxy on this machine (Tailscale Serve, nginx, caddy) delivers someone else's request from loopback; the header it
  // adds says so, and such a request is not this machine's (#403). A forward that adds none (ssh -L, socat) looks local:
  // SECURITY.md says not to expose one.
  if (FORWARDING_HEADERS.some((h) => c.req.header(h) !== undefined)) return false;
  const peer = remoteAddress(c);
  if (peer === undefined) return true;
  const a = peer.trim().toLowerCase().replace(/^::ffff:/, '');
  return a === '::1' || a.startsWith('127.');
}

/** The peer's address on the node server; undefined where there is no socket (an in-process request). */
function remoteAddress(c: Context): string | undefined {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } }; server?: { incoming?: { socket?: { remoteAddress?: string } } } } | undefined;
  return (env?.server ?? env)?.incoming?.socket?.remoteAddress;
}

/**
 * Binding to 127.0.0.1 keeps other machines out, not other websites: any page the user visits can
 * send requests to localhost, and a DNS-rebinding page can read the answers. The UI talks to its
 * own server, so everything else is refused: a Host that is not one of this machine's names, a
 * cross-site Sec-Fetch-Site (but for the OAuth callback's navigation, `oauthCallbackNavigation`), an Origin from somewhere else. This is not authentication — anyone who
 * can reach the port as this machine can still use it (see SECURITY.md).
 */
export function allowedHosts(bindHost: string, extra: readonly string[] = [], net: HostNet = OS_NET): Set<string> {
  const hosts = new Set(['localhost', '127.0.0.1', '::1', ...extra.map((h) => h.toLowerCase())]);
  if (isWildcardBind(bindHost)) {
    const name = net.hostname().toLowerCase();
    for (const h of [name, name.replace(/\.local$/, ''), `${name.replace(/\.local$/, '')}.local`]) hosts.add(h);
    for (const list of Object.values(net.interfaces())) for (const a of list ?? []) hosts.add(a.address.toLowerCase());
  } else hosts.add(bindHost.toLowerCase());
  return hosts;
}

/** What the guard asks of a host list: a Set as `allowedHosts` builds it, or `liveHosts`' one that follows the machine (#599). */
export interface HostList { has(name: string): boolean }
/** Where this machine's names and addresses are read from: the OS, or a test's machine that changes networks. */
export interface HostNet { interfaces(): Record<string, readonly { address: string }[] | undefined>; hostname(): string }
const OS_NET: HostNet = { interfaces: networkInterfaces, hostname: osHostname };
const isWildcardBind = (bindHost: string) => bindHost === '0.0.0.0' || bindHost === '::';

/** A Host that misses reads the interfaces again at most this often (#599): a burst of refused requests costs one read, not one each. */
export const HOSTS_MISS_REREAD_MS = 2_000;
/** A Host that hits is checked against a reading at most this old (#599), so an address the machine has left stops passing. */
export const HOSTS_MAX_AGE_MS = 60_000;

/**
 * `allowedHosts` for a server that outlives its network (#599): on a wildcard bind the machine's names are what the OS
 * reports now, not at startup (another Wi-Fi after a sleep, a DHCP renewal, Tailscale or a VPN coming up), and `extra`
 * is `allowed_hosts` as the local config stands at each request. It is exactly as strict: the Host is only ever looked
 * up, never added, so what passes is still loopback, the hostname forms, an address on one of this machine's interfaces
 * and a declared name. A miss or an old reading asks the OS again; nothing in a request decides what the answer holds.
 */
export function liveHosts(bindHost: string, extra: () => readonly string[] | undefined, o: { net?: HostNet; now?: () => number } = {}): HostList {
  const net = o.net ?? OS_NET, now = o.now ?? Date.now, follows = isWildcardBind(bindHost);
  let own = allowedHosts(bindHost, [], net), readAt = now();
  const known = (name: string) => own.has(name) || (extra() ?? []).some((h) => h.toLowerCase() === name);
  return {
    has(name) {
      const hit = known(name), age = now() - readAt;
      // A specific bind has one name for good. A clock set back (age < 0) counts as old, and the read resets it: still bounded.
      if (!follows || (age >= 0 && age < (hit ? HOSTS_MAX_AGE_MS : HOSTS_MISS_REREAD_MS))) return hit;
      own = allowedHosts(bindHost, [], net); readAt = now();
      return known(name);
    },
  };
}

/** `example.com:4300` → `example.com`, `[::1]:4300` → `::1`. */
export function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));
  return h.replace(/:\d+$/, '');
}

/**
 * The UI is served by this server, so its requests carry an Origin naming the Host they are sent to
 * (the Vite dev proxy keeps both at :5173). A hostname match alone would let a page on any other
 * localhost port in: the port is compared too.
 */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);
const originHostname = (origin: string) => { try { return hostnameOf(new URL(origin).host); } catch { return ''; } };

export function sameOrigin(origin: string, host: string): boolean {
  let u: URL;
  try { u = new URL(origin); } catch { return false; }   // "null" or garbage
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const port = (h: string, def: string) => { const m = /:(\d+)$/.exec(h.replace(/^\[[^\]]*\]/, '')); return m ? m[1] : def; };
  const def = u.protocol === 'https:' ? '443' : '80';
  return hostnameOf(u.host) === hostnameOf(host) && port(u.host, def) === port(host.trim().toLowerCase(), def);
}

/** Where an OAuth provider sends the browser back after a worker MCP server's sign-in (#526): `mcpOAuth.ts` answers it. */
export const OAUTH_CALLBACK_PATH = '/oauth/callback';

/**
 * The one cross-site request the guard lets in (#526): the browser coming back from an OAuth provider's site. It is a
 * GET of exactly `OAUTH_CALLBACK_PATH`, as a top-level navigation (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`:
 * never a fetch, an image, a script or a frame, so the page that sent it cannot read the answer), and the Host and Origin
 * checks still apply to it. Nothing rides on the request but `code` and `state`: the route does nothing unless `state`
 * is the unguessable, single-use, ten-minute value of a sign-in this machine's user started (held in memory), so a page
 * that sends the browser here on its own gets a static refusal and changes nothing.
 */
export function oauthCallbackNavigation(c: Context): boolean {
  return c.req.method === 'GET' && c.req.path === OAUTH_CALLBACK_PATH && c.req.header('sec-fetch-mode') === 'navigate' && c.req.header('sec-fetch-dest') === 'document';
}

/** `lanOnly` (with `lan_access`, #255): also refuse a peer outside the local network, and one whose address is unknown. */
export function requestGuard(hosts: HostList, log?: (level: 'warn', msg: string) => void, o: { lanOnly?: boolean; declared?: readonly string[] | (() => readonly string[] | undefined) } = {}): MiddlewareHandler {
  // A name the user put in allowed_hosts is trusted as an Origin on any port (a proxy in front may rewrite Host); loopback never is.
  // Given as a function it is read at each request, so a name added or removed applies to the next one (#599).
  const declared = (origin: string) => { const name = originHostname(origin); return !LOOPBACK.has(name) && ((typeof o.declared === 'function' ? o.declared() : o.declared) ?? []).some((h) => h.toLowerCase() === name); };
  return async (c, next) => {
    const refuse = (why: string) => { log?.('warn', `refused ${c.req.method} ${c.req.path}: ${why}`); return c.json({ error: `planestro only answers its own UI (${why})` }, 403); };
    if (o.lanOnly) {
      const peer = remoteAddress(c);
      if (!peer || !isLanAddress(peer)) return refuse(`request from ${peer ?? 'an unknown address'}, outside the local network (lan_access answers only the LAN)`);
    }
    const host = c.req.header('host');
    if (!host || !hosts.has(hostnameOf(host))) return refuse(`unexpected Host ${host ?? '(none)'}; add it to allowed_hosts in planestro.local.yml if it is this machine`);
    const site = c.req.header('sec-fetch-site');
    const safe = c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS';
    if (site === 'cross-site' && !oauthCallbackNavigation(c)) return refuse('cross-site request');
    // Another port on this machine is "same-site" to the browser: a dev server or a page a worker just built.
    if (site === 'same-site' && !safe) return refuse('request from another site on this machine');
    const origin = c.req.header('origin');
    if (origin !== undefined && !sameOrigin(origin, host) && !declared(origin)) return refuse(`request from ${origin}`);
    // A form or text/plain body skips the CORS preflight; the UI only ever sends JSON or a multipart upload.
    if (!safe && /^\s*(text\/plain|application\/x-www-form-urlencoded)/i.test(c.req.header('content-type') ?? '')) return refuse('a form or text/plain body');
    await next();
  };
}
