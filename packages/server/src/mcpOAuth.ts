/**
 * Worker MCP servers that sign in with OAuth (#526): an HTTP server in `mcp_servers` with an `oauth` entry. planestro
 * is the OAuth client, so every runner gets the same login and a turn never depends on a CLI's own token store.
 *
 * - **Sign-in** (`McpSignIns`, from Settings on this machine only): the 401's `WWW-Authenticate` and RFC 9728 say where
 *   the authorization server is, RFC 8414 / OpenID discovery say what it offers, a client is the one the user entered,
 *   else the one registered before, else registered now (RFC 7591), and the browser goes there with a code challenge
 *   (PKCE, S256), a `state` and the `resource` (RFC 8707). The provider sends it back to `OAUTH_CALLBACK_PATH`; the code
 *   is traded for tokens only for the `state` of a sign-in pending in memory, once, within ten minutes, after the `iss`
 *   check (RFC 9207). The protocol's requests are the MCP SDK's own helpers (`client/auth.js`); what is ours is the
 *   policy around them: https only, the issuer and PKCE checks, where things are kept, and that no turn ever starts one.
 * - **The login** lives beside the server in planestro.local.yml and is a key like `env` and `headers`: `publicLocal`
 *   shows only that it is set, and nothing here returns, logs or journals a token (errors are scrubbed of them).
 * - **Turns** never wait for a person (invariant 2): `mcpTurnAuth` renews the login in code before a turn and answers
 *   either the header or why the server needs signing in (the engine blocks `mcp_auth`); `mcpLogin` is what a running
 *   turn holds to renew it again, and a renewal the authorization server refuses ends the login, in words.
 */
import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { discoverAuthorizationServerMetadata, discoverOAuthServerInfo, exchangeAuthorization, extractWWWAuthenticateParams, refreshAuthorization, registerClient, selectClientAuthMethod, startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthError, ServerError, TemporarilyUnavailableError, TooManyRequestsError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { checkResourceAllowed, resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js';
import type { AuthorizationServerMetadata, OAuthClientMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import type { LocalConfig, McpOAuth } from '@planestro/shared';
import { OAUTH_CALLBACK_PATH, fromThisMachine, isLoopbackBind } from './guard.ts';

/** What the sign-in needs of the store: the machine-local file, read and written whole. */
export interface OAuthStore { readonly local: LocalConfig; updateLocal(patch: Partial<LocalConfig>): LocalConfig }
type Tokens = NonNullable<McpOAuth['tokens']>;
type Server = LocalConfig['mcp_servers'][string];

/** A sign-in the user started lasts this long: the provider's page is open in their browser meanwhile. */
export const SIGN_IN_TTL_MS = 10 * 60_000;
/** A login issued this recently is used as it is: a turn that starts right after a sign-in or another turn's renewal asks nothing. */
export const FRESH_FOR_MS = 5 * 60_000;
/** A call made with less than this left on the token renews it first. */
export const RENEW_BEFORE_MS = 2 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const noSlash = (u: string) => u.replace(/\/$/, '');
const isLoopbackHttp = (url: string) => { try { const u = new URL(url); return u.protocol === 'http:' && LOOPBACK.has(u.hostname); } catch { return false; } };
const INITIALIZE = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'planestro', version: '1' } } };

/** Whether this server signs in with OAuth. */
export const isOAuth = (s: Server | undefined): s is Server & { url: string; oauth: McpOAuth } => Boolean(s?.url && s.oauth);

/**
 * Every OAuth request goes through this: an endpoint is https, or loopback http when the MCP server itself is (a server
 * under development on this machine, the tests), and no redirect is followed. A server's metadata names the urls
 * planestro then calls, so without it a server could point the token request at a service on this machine or network.
 */
export function oauthFetchPolicy(serverUrl: string, inner: FetchLike = fetch): FetchLike {
  const local = isLoopbackHttp(serverUrl);
  return async (url, init) => {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' && !(local && isLoopbackHttp(u.href))) throw new Error(`${u.origin} is not https: an OAuth endpoint must be`);
    return inner(url, { ...init, redirect: 'manual', signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  };
}

/** Where the provider sends the browser back: this server on loopback (RFC 8252), by the name providers accept (`localhost`). */
export function redirectUriFor(bind: { host: string; port: number }): string | undefined {
  const wildcard = bind.host === '0.0.0.0' || bind.host === '::';
  return wildcard || isLoopbackBind(bind.host) ? `http://localhost:${bind.port}${OAUTH_CALLBACK_PATH}` : undefined;
}

// ---- the login, in the store

function putOAuth(store: OAuthStore, name: string, next: (o: McpOAuth) => McpOAuth): void {
  const s = store.local.mcp_servers[name];
  if (!s?.oauth) return;
  // An undefined value is left out of the file (YAML.stringify drops it).
  store.updateLocal({ mcp_servers: { ...store.local.mcp_servers, [name]: { ...s, oauth: next(s.oauth) } } });
}
const sameLogin = (a: Tokens | undefined, b: Tokens) => a?.obtained_at === b.obtained_at && a.access_token === b.access_token;

/** End a login, saying why: only the one that was judged, never one a sign-in has replaced since. */
function lapse(store: OAuthStore, name: string, t: Tokens, why: string): void {
  if (!sameLogin(store.local.mcp_servers[name]?.oauth?.tokens, t)) return;
  putOAuth(store, name, ({ tokens: _gone, ...o }) => ({ ...o, lapsed: why }));
}

/** How a sign-out went at the provider (RFC 7009): revoked there, no endpoint to ask, or asked and not answered. `said` is the sentence for the user. */
export interface SignedOut { local: LocalConfig; revoked: 'yes' | 'no_endpoint' | 'failed'; said: string }

/**
 * Sign out. The login is deleted here first, whatever follows: from that write on no turn starts with it, and a turn
 * in flight has its next call to the server refused (the engine's `mcpRefusal`). Then the provider is asked to revoke
 * it, best effort: with a `revocation_endpoint` in its metadata the refresh token and the access token are posted
 * there. What came of that is said, never assumed: with no endpoint, or no answer, the token may stay valid at the
 * provider until it expires, and the card says so (`lapsed`). The registered client stays for the next sign-in.
 */
export async function signOut(store: OAuthStore, name: string, o: OAuthOptions = {}): Promise<SignedOut> {
  const s = store.local.mcp_servers[name];
  if (!s) throw new Error(`no MCP server ${name} on this machine`);
  if (!isOAuth(s)) throw new Error(`${name} does not sign in with OAuth`);
  const t = s.oauth.tokens;
  putOAuth(store, name, ({ tokens: _gone, lapsed: _why, ...rest }) => ({ ...rest, ...(t ? { lapsed: 'it was signed out' } : {}) }));
  if (!t) return { local: store.local, revoked: 'yes', said: `${name} was not signed in.` };
  const r = await revokeAt(s, t, o);
  const host = (() => { try { return new URL(t.issuer).host; } catch { return 'the provider'; } })();
  const said = r === 'yes' ? `${name} is signed out, and its login is revoked at ${host}.`
    : r === 'no_endpoint' ? `${name} is signed out here; ${host} has no revocation endpoint, so the token may stay valid there until it expires.`
    : `${name} is signed out here; ${host} could not be asked to revoke the login (${r.failed}), so the token may stay valid there until it expires.`;
  const revoked = typeof r === 'string' ? r : 'failed';
  // Only while it is still signed out: a sign-in since then is not written over.
  if (!store.local.mcp_servers[name]?.oauth?.tokens) putOAuth(store, name, (cur) => ({ ...cur, lapsed: revoked === 'yes' ? `it was signed out (and revoked at ${host})` : `it was signed out here; ${revoked === 'no_endpoint' ? `${host} has no revocation endpoint` : `${host} could not be asked to revoke it`}, so the token may stay valid there until it expires` }));
  return { local: store.local, revoked, said };
}

/**
 * RFC 7009, the one request here the MCP SDK has no helper for: `token` and `token_type_hint` as a form, with the
 * client's authentication as the token endpoint takes it, through the same https-only policy. The refresh token first
 * (revoking it ends the grant), then the access token. A 200 is a revocation; anything else is said.
 */
async function revokeAt(s: Server & { url: string; oauth: McpOAuth }, t: Pick<Tokens, 'access_token' | 'refresh_token' | 'issuer' | 'client_id'>, o: OAuthOptions): Promise<'yes' | 'no_endpoint' | { failed: string }> {
  const fetchFn = oauthFetchPolicy(s.url, o.fetch);
  const secrets = [t.access_token, t.refresh_token ?? ''];
  try {
    const metadata = await discoverAuthorizationServerMetadata(t.issuer, { fetchFn }) as (AuthorizationServerMetadata & { revocation_endpoint?: string; revocation_endpoint_auth_methods_supported?: string[] }) | undefined;
    if (!metadata || noSlash(metadata.issuer) !== noSlash(t.issuer)) return { failed: 'its metadata could not be read' };
    if (!metadata.revocation_endpoint) return 'no_endpoint';
    const client = clientOf(s.oauth, t.client_id);
    const methods = metadata.revocation_endpoint_auth_methods_supported ?? metadata.token_endpoint_auth_methods_supported ?? [];
    for (const [token, hint] of [[t.refresh_token, 'refresh_token'], [t.access_token, 'access_token']] as const) {
      if (!token) continue;
      const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' });
      const form = new URLSearchParams({ token, token_type_hint: hint });
      const method = client.client_secret ? selectClientAuthMethod(client, methods) : 'none';
      if (method === 'client_secret_basic') headers.set('authorization', `Basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret!)}`).toString('base64')}`);
      else { form.set('client_id', client.client_id); if (method === 'client_secret_post') form.set('client_secret', client.client_secret!); }
      const r = await fetchFn(metadata.revocation_endpoint, { method: 'POST', headers, body: form });
      await r.body?.cancel().catch(() => {});
      if (!r.ok) return { failed: `it answered ${r.status}` };
    }
    return 'yes';
  } catch (e) { return { failed: scrubbed((e as Error).message ?? String(e), s, secrets) }; }
}

/** The client a login was issued to, with its secret if it has one: the one registered, or the one the user entered. */
function clientOf(o: McpOAuth, clientId: string): { client_id: string; client_secret?: string } {
  const secret = o.registration?.client_id === clientId ? o.registration.client_secret : o.client_id === clientId ? o.client_secret : undefined;
  return { client_id: clientId, ...(secret ? { client_secret: secret } : {}) };
}

/** Every secret a server holds, for cutting out of anything said about it. */
export function oauthSecrets(s: Server | undefined): string[] {
  const o = s?.oauth;
  return [o?.client_secret, o?.registration?.client_secret, o?.tokens?.access_token, o?.tokens?.refresh_token].filter((v): v is string => typeof v === 'string' && v.length >= 4);
}
const scrubbed = (text: string, s: Server | undefined, more: string[] = []) => [...oauthSecrets(s), ...more.filter((v) => v.length >= 4)].reduce((t, v) => t.split(v).join('…'), text).replace(/\s+/g, ' ').trim().slice(0, 300);

/** Why a server has no login to use, in words; undefined when it has one for the url it now names. */
export function signInNeeded(s: Server): string | undefined {
  const o = s.oauth;
  if (!o?.tokens) return o?.lapsed ?? 'it has not been signed in yet';
  if (o.tokens.url !== s.url) return 'its url changed since it was signed in';
  return undefined;
}

// ---- discovery

interface Discovered { issuer: string; metadata: AuthorizationServerMetadata; resource: string; scope?: string }

/** An unauthenticated request, as a client's first one is: a 401 is how a server says it wants a login (and where its metadata is). */
async function challenge(url: string, headers: Record<string, string> | undefined, fetchFn: FetchLike): Promise<Response> {
  return fetchFn(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(INITIALIZE), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

/** True when the server answers an unauthenticated request with a 401: it signs in (Import and Test ask this). False when it answers anything else, or not at all. */
export async function asksForLogin(url: string, headers: Record<string, string> | undefined, fetchFn: FetchLike = fetch): Promise<boolean> {
  try { const r = await challenge(url, headers, fetchFn); await r.body?.cancel().catch(() => {}); return r.status === 401; } catch { return false; }
}

async function discover(s: Server & { url: string; oauth: McpOAuth }, fetchFn: FetchLike): Promise<Discovered> {
  let resourceMetadataUrl: URL | undefined, challenged: string | undefined;
  try {
    const r = await challenge(s.url, s.headers, fetchFn);
    if (r.status === 401) ({ resourceMetadataUrl, scope: challenged } = extractWWWAuthenticateParams(r));
    await r.body?.cancel().catch(() => {});
  } catch { /* the well-known addresses are asked next */ }
  const info = await discoverOAuthServerInfo(s.url, { resourceMetadataUrl, fetchFn });
  const metadata = info.authorizationServerMetadata;
  if (!metadata) throw new Error(`no authorization server metadata was found for ${info.authorizationServerUrl} (RFC 8414 or OpenID discovery)`);
  // RFC 8414 §3.3: a document that names another issuer is not this server's (a trailing slash apart: the SDK builds one).
  if (noSlash(metadata.issuer) !== noSlash(info.authorizationServerUrl)) throw new Error(`the metadata at ${info.authorizationServerUrl} names another issuer (${metadata.issuer}): refused`);
  // The MCP authorization spec: a server that does not say it supports PKCE is not signed in to.
  if (!metadata.code_challenge_methods_supported?.includes('S256')) throw new Error(`${metadata.issuer} does not say it supports PKCE with S256 (code_challenge_methods_supported): refused`);
  const prm = info.resourceMetadata;
  const own = resourceUrlFromServerUrl(s.url);
  if (prm && !checkResourceAllowed({ requestedResource: own, configuredResource: prm.resource })) throw new Error(`the server's metadata is for another resource (${prm.resource}), not ${own.href}: refused`);
  // What to ask for: what the user set, else what the 401 asked, else what the resource lists; plus a refresh token where one is offered.
  let scope = s.oauth.scope ?? challenged ?? prm?.scopes_supported?.join(' ');
  if (!s.oauth.scope && metadata.scopes_supported?.includes('offline_access') && !scope?.split(' ').includes('offline_access')) scope = scope ? `${scope} offline_access` : 'offline_access';
  return { issuer: metadata.issuer, metadata, resource: prm?.resource ?? noSlash(own.href), ...(scope ? { scope } : {}) };
}

// ---- sign-in

interface Pending { name: string; url: string; issuer: string; metadata: AuthorizationServerMetadata; client: { client_id: string; client_secret?: string }; verifier: string; redirectUri: string; resource: string; expiresAt: number }
export type SignInResult = { ok: true; name: string } | { ok: false; error: string };

/** Sign-ins in progress, in memory only: a restart forgets them, and the user starts again. */
export class McpSignIns {
  private pending = new Map<string, Pending>();
  constructor(private store: OAuthStore, private o: { fetch?: FetchLike; now?: () => number } = {}) {}
  private now(): number { return this.o.now?.() ?? Date.now(); }

  /** Start a sign-in: discover, find or register the client, and answer the provider's page for the user's browser. Nothing is kept on disk but a new registration. */
  async start(name: string, redirectUri: string): Promise<{ url: string; expires_at: string }> {
    const s = this.store.local.mcp_servers[name];
    if (!s) throw new Error(`no MCP server ${name} on this machine`);
    if (!isOAuth(s)) throw new Error(`${name} does not sign in with OAuth: turn that on for it first (Edit)`);
    const fetchFn = oauthFetchPolicy(s.url, this.o.fetch);
    try {
      const found = await discover(s, fetchFn);
      const reg = s.oauth.registration;
      let client: Pending['client'];
      if (s.oauth.client_id) client = clientOf(s.oauth, s.oauth.client_id);
      // A client belongs to the authorization server that issued it, and to the address it was registered for.
      else if (reg && noSlash(reg.issuer) === noSlash(found.issuer) && reg.redirect_uri === redirectUri) client = clientOf(s.oauth, reg.client_id);
      else if (found.metadata.registration_endpoint) {
        const full = await registerClient(found.issuer, { metadata: found.metadata, scope: found.scope, fetchFn,
          clientMetadata: { client_name: 'planestro', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', application_type: 'native' } as OAuthClientMetadata });
        client = { client_id: full.client_id, ...(full.client_secret ? { client_secret: full.client_secret } : {}) };
        putOAuth(this.store, name, (o) => ({ ...o, registration: { issuer: found.issuer, ...client, redirect_uri: redirectUri, registered_at: new Date(this.now()).toISOString() } }));
      } else throw new Error(`${found.issuer} registers no client by itself: register an app there with the redirect URI ${redirectUri}, then enter its client id for ${name} (Edit)`);
      const state = randomBytes(32).toString('base64url');
      const { authorizationUrl, codeVerifier } = await startAuthorization(found.issuer, { metadata: found.metadata, clientInformation: client, redirectUrl: redirectUri, scope: found.scope, state, resource: found.resource });
      // The page opens this in the browser: only ever a web address (a server's metadata chose it).
      if (authorizationUrl.protocol !== 'https:' && !(isLoopbackHttp(s.url) && isLoopbackHttp(authorizationUrl.href))) throw new Error(`${found.issuer}'s sign-in page is not https: refused`);
      const expiresAt = this.now() + SIGN_IN_TTL_MS;
      // One sign-in per server at a time: starting again forgets the earlier link.
      for (const [k, p] of this.pending) if (p.name === name || p.expiresAt <= this.now()) this.pending.delete(k);
      this.pending.set(state, { name, url: s.url, issuer: found.issuer, metadata: found.metadata, client, verifier: codeVerifier, redirectUri, resource: found.resource, expiresAt });
      return { url: authorizationUrl.href, expires_at: new Date(expiresAt).toISOString() };
    } catch (e) { throw new Error(`${name}: ${scrubbed((e as Error).message ?? String(e), this.store.local.mcp_servers[name])}`, { cause: e }); }
  }

  /** The provider sent the browser back. `state` is looked up and forgotten before anything else, so it works once whatever comes of it. */
  async finish(q: { state?: string; code?: string; error?: string; iss?: string }): Promise<SignInResult> {
    const p = q.state ? this.pending.get(q.state) : undefined;
    if (!p) return { ok: false, error: 'This is not a sign-in planestro is waiting for: the link was used already, it expired, or it was not started from Settings on this machine.' };
    this.pending.delete(q.state!);
    if (p.expiresAt <= this.now()) return { ok: false, error: `The sign-in to ${p.name} took more than ${SIGN_IN_TTL_MS / 60_000} minutes: start it again from Settings.` };
    // RFC 9207, as the MCP spec has it: an `iss` that is there must be the issuer the sign-in went to, exactly; one that
    // is promised must be there. On a mismatch nothing else in the response is acted on or shown.
    if (q.iss !== undefined ? q.iss !== p.issuer : (p.metadata as { authorization_response_iss_parameter_supported?: boolean }).authorization_response_iss_parameter_supported === true) return { ok: false, error: `The answer did not come from ${p.name}'s authorization server (${p.issuer}): nothing was signed in.` };
    if (q.error) return { ok: false, error: `${p.name} was not signed in: its authorization server answered ${/^[a-z_]{1,40}$/.test(q.error) ? q.error : 'an error'}.` };
    if (!q.code) return { ok: false, error: `${p.name} was not signed in: the answer carried no code.` };
    const s = this.store.local.mcp_servers[p.name];
    if (!isOAuth(s) || s.url !== p.url) return { ok: false, error: `${p.name} changed while it was being signed in: start again from Settings.` };
    try {
      const t = await exchangeAuthorization(p.issuer, { metadata: p.metadata, clientInformation: p.client, authorizationCode: q.code, codeVerifier: p.verifier, redirectUri: p.redirectUri, resource: p.resource, fetchFn: oauthFetchPolicy(p.url, this.o.fetch) });
      if (t.token_type.toLowerCase() !== 'bearer') return { ok: false, error: `${p.name} was not signed in: its token is a ${scrubbed(t.token_type, undefined, [t.access_token])} one, and planestro sends Bearer tokens.` };
      const at = this.now();
      putOAuth(this.store, p.name, ({ lapsed: _was, ...o }) => ({ ...o, tokens: tokensFrom(t, at, { issuer: p.issuer, client_id: p.client.client_id, resource: p.resource, url: p.url }) }));
      return { ok: true, name: p.name };
    } catch (e) {
      return { ok: false, error: `${p.name} was not signed in: ${e instanceof OAuthError ? `its authorization server refused the code (${e.errorCode})` : scrubbed((e as Error).message ?? String(e), s)}.` };
    }
  }
}

function tokensFrom(t: { access_token: string; refresh_token?: string; expires_in?: number; scope?: string }, at: number, bound: Pick<Tokens, 'issuer' | 'client_id' | 'resource' | 'url'>): Tokens {
  return {
    access_token: t.access_token, ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}),
    ...(typeof t.expires_in === 'number' && Number.isFinite(t.expires_in) ? { expires_at: new Date(at + t.expires_in * 1000).toISOString() } : {}),
    obtained_at: new Date(at).toISOString(), ...(t.scope ? { scope: t.scope } : {}), ...bound,
  };
}

// ---- renewing

export type Renewed = { ok: true } | { ok: false; lapsed: boolean; why: string };
export interface OAuthOptions { fetch?: FetchLike; now?: () => number }

/** One renewal per server at a time: a refresh token that rotates is spent by its first use, so a second turn waits for the first one's answer. */
const renewing = new WeakMap<OAuthStore, Map<string, Promise<Renewed>>>();

/**
 * Renew a login with its refresh token. A refusal by the authorization server ends the login (it needs signing in
 * again); a server that could not be reached leaves it as it was (`lapsed: false`), for the caller to judge by the clock.
 */
export function renew(store: OAuthStore, name: string, o: OAuthOptions = {}): Promise<Renewed> {
  let mine = renewing.get(store);
  if (!mine) renewing.set(store, mine = new Map());
  const running = mine.get(name);
  if (running) return running;
  const run = renewOnce(store, name, o).finally(() => mine.delete(name));
  mine.set(name, run);
  return run;
}

async function renewOnce(store: OAuthStore, name: string, o: OAuthOptions): Promise<Renewed> {
  const s = store.local.mcp_servers[name];
  const t = s?.oauth?.tokens;
  if (!isOAuth(s) || !t) return { ok: false, lapsed: true, why: s && signInNeeded(s) || 'it is not signed in' };
  if (!t.refresh_token) return { ok: false, lapsed: true, why: 'its login cannot be renewed (the server gave no refresh token)' };
  const fetchFn = oauthFetchPolicy(s.url, o.fetch);
  try {
    const metadata = await discoverAuthorizationServerMetadata(t.issuer, { fetchFn });
    if (!metadata || noSlash(metadata.issuer) !== noSlash(t.issuer)) return { ok: false, lapsed: false, why: `its authorization server's metadata could not be read (${t.issuer})` };
    const next = await refreshAuthorization(t.issuer, { metadata, clientInformation: clientOf(s.oauth, t.client_id), refreshToken: t.refresh_token, resource: t.resource, fetchFn });
    // Kept only if it is still the login that was renewed: a sign-in or sign-out meanwhile wins.
    // One that was signed out while it was renewed is not kept, and what the renewal made is revoked too.
    if (!store.local.mcp_servers[name]?.oauth?.tokens) void revokeAt(s, { ...t, access_token: next.access_token, refresh_token: next.refresh_token }, o);
    if (sameLogin(store.local.mcp_servers[name]?.oauth?.tokens, t)) putOAuth(store, name, (cur) => ({ ...cur, tokens: tokensFrom({ ...next, scope: next.scope ?? t.scope }, o.now?.() ?? Date.now(), { issuer: t.issuer, client_id: t.client_id, resource: t.resource, url: t.url }) }));
    return { ok: true };
  } catch (e) {
    if (e instanceof OAuthError && !(e instanceof ServerError) && !(e instanceof TemporarilyUnavailableError) && !(e instanceof TooManyRequestsError)) {
      const why = `its authorization server refused to renew the login (${e.errorCode})`;
      lapse(store, name, t, why);
      return { ok: false, lapsed: true, why };
    }
    return { ok: false, lapsed: false, why: `its authorization server could not be asked to renew the login (${scrubbed((e as Error).message ?? String(e), s)})` };
  }
}

const endsAt = (t: Tokens) => (t.expires_at ? Date.parse(t.expires_at) : undefined);
const bearer = (t: Tokens) => `Bearer ${t.access_token}`;

/**
 * The login for a turn about to start: the `Authorization` value, or why the server needs signing in. With `network`
 * (a live engine) a login older than `FRESH_FOR_MS` is renewed first, which also proves it was not revoked; one that
 * cannot be renewed is asked of the server itself, and a 401 ends it. Nothing here waits on a person.
 */
export async function mcpTurnAuth(store: OAuthStore, name: string, o: OAuthOptions & { network: boolean }): Promise<{ authorization: string } | { needs: string }> {
  const now = () => o.now?.() ?? Date.now();
  const s = store.local.mcp_servers[name];
  if (!isOAuth(s)) return { needs: 'it does not sign in with OAuth' };
  const missing = signInNeeded(s);
  const t = s.oauth.tokens;
  if (missing || !t) return { needs: missing ?? 'it is not signed in' };
  const end = endsAt(t);
  const left = end === undefined ? Infinity : end - now();
  if (!o.network || (now() - Date.parse(t.obtained_at) < FRESH_FOR_MS && left > RENEW_BEFORE_MS)) return left > 0 ? { authorization: bearer(t) } : { needs: 'its login has expired' };
  if (t.refresh_token) {
    const r = await renew(store, name, o);
    const cur = store.local.mcp_servers[name]?.oauth?.tokens;
    if (r.ok && cur) return { authorization: bearer(cur) };
    if (!r.ok && r.lapsed) return { needs: r.why };
    // The authorization server did not answer: the token it gave still stands while its time lasts.
    if (cur && left > RENEW_BEFORE_MS) return { authorization: bearer(cur) };
    return { needs: `${r.ok ? 'its login went while it was renewed' : r.why}, and the token it has ${left > 0 ? 'is about to expire' : 'has expired'}: unblock to try again, or sign in again` };
  }
  if (left <= RENEW_BEFORE_MS) { const why = 'its login expired, and the server gave no refresh token to renew it with'; lapse(store, name, t, why); return { needs: why }; }
  // No renewal to prove it by: ask the server itself. Only a 401 says the login is gone; anything else is not about the login.
  try {
    const r = await (o.fetch ?? fetch)(s.url, { method: 'POST', headers: { ...s.headers, authorization: bearer(t), 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(INITIALIZE), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    await r.body?.cancel().catch(() => {});
    if (r.status === 401) { const why = 'the server no longer accepts its login (401)'; lapse(store, name, t, why); return { needs: why }; }
  } catch { /* unreachable now: the session finds that out as it does for any server */ }
  return { authorization: bearer(t) };
}

/** A signed-in server as a running turn holds it: the header now, whether it is about to end, a renewal in code, and a fetch that does all three. */
export interface McpLogin {
  /** The `Authorization` value as the store has it now; undefined once the login is gone. */
  authorization(): string | undefined;
  /** True when the token ends within `ms` (false when its end is not known). */
  endsWithin(ms: number): boolean;
  /** Renew it. Undefined when the login holds; else why not, in words for the worker. */
  renew(): Promise<string | undefined>;
  /** A fetch for this server only: it carries the token, renews one about to end, and on a 401 renews once and asks again. A 401 that stands ends the login. */
  fetch: FetchLike;
}

/** What a worker is told when a server's login ended under its turn: what it is, who can mend it, what to do now. */
export const loginEnded = (name: string, why: string): string => `${name}'s login ended during this turn (${why}). It needs signing in again (Settings → MCP servers), which only the user can do. Do not call ${name} again: finish the work that does not need it, or report_blocked saying what still needs ${name}.`;

export function mcpLogin(store: OAuthStore, name: string, o: OAuthOptions = {}): McpLogin {
  const now = () => o.now?.() ?? Date.now();
  const tokens = () => { const s = store.local.mcp_servers[name]; return isOAuth(s) && !signInNeeded(s) ? s.oauth.tokens : undefined; };
  const login: McpLogin = {
    authorization: () => { const t = tokens(); return t ? bearer(t) : undefined; },
    endsWithin: (ms) => { const t = tokens(); const end = t ? endsAt(t) : undefined; return end !== undefined && end - now() < ms; },
    renew: async () => {
      const t = tokens();
      if (!t) return loginEnded(name, signInNeeded(store.local.mcp_servers[name] ?? { args: [], env: {}, headers: {} }) ?? 'it is not signed in');
      const r = await renew(store, name, o);
      if (r.ok) return tokens() ? undefined : loginEnded(name, 'it was signed out');
      // Not renewed, but not refused either: the token stands while its time lasts.
      if (!r.lapsed && !login.endsWithin(0)) return undefined;
      return loginEnded(name, r.why);
    },
    fetch: async (url, init) => {
      const send = (auth: string | undefined) => { const headers = new Headers(init?.headers); if (auth) headers.set('authorization', auth); else headers.delete('authorization'); return (o.fetch ?? fetch)(url, { ...init, headers }); };
      const before = tokens();
      if (before?.refresh_token && login.endsWithin(RENEW_BEFORE_MS)) await renew(store, name, o);
      const sent = tokens();
      const first = await send(sent ? bearer(sent) : undefined);
      if (first.status !== 401 || !sent) return first;
      // The server refused the token. Renew once, in code, and ask again; if that is refused too the login is over.
      const r = sent.refresh_token ? await renew(store, name, o) : { ok: false as const, lapsed: true, why: 'the server no longer accepts its login (401)' };
      const next = tokens();
      if (r.ok && next && !sameLogin(next, sent)) {
        await first.body?.cancel().catch(() => {});
        const second = await send(bearer(next));
        if (second.status === 401) lapse(store, name, next, 'the server refused a login it had just renewed (401)');
        return second;
      }
      if (!r.ok && r.lapsed && !sent.refresh_token) lapse(store, name, sent, r.why);
      return first;
    },
  };
  return login;
}

// ---- routes

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
/** What the browser shows when the provider sends it back: plain, with nothing of the request in it but our own words. */
export function callbackPage(r: SignInResult): string {
  const title = r.ok ? `Signed in to ${r.name}` : 'Not signed in';
  const body = r.ok ? `planestro now holds the login for <b>${esc(r.name)}</b>. You can close this tab.` : esc(r.error);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · planestro</title>
<style>:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{max-width:30rem;margin:3rem auto;padding:0 1rem;line-height:1.5}</style></head>
<body><h1>${esc(title)}</h1><p>${body}</p><p><a href="/settings?tab=access#setting-mcp_servers">Back to Settings → MCP servers</a></p></body></html>
`;
}

/**
 * The sign-in's routes, on the app itself (before `/api`'s own): start and sign out from Settings, and the callback.
 * A sign-in that finishes is told to the engine (`onSignedIn`), which unblocks the items that stopped for it.
 * Starting one is this machine's only: the provider sends the browser back to loopback, and what comes of it is a
 * credential. The callback is the guard's one cross-site exception (`oauthCallbackNavigation`); it reads `state`,
 * `code`, `error` and `iss` and nothing else, and answers a static page.
 */
export function mcpOAuthRoutes(app: Hono, store: OAuthStore, signIns: McpSignIns, bind: { host: string; port: number }, view: (local: LocalConfig) => unknown = (l) => l, o: OAuthOptions & { /** A sign-in finished: the engine sends the items that waited on it back to work. */ onSignedIn?: (name: string) => void } = {}): void {
  const page = (r: SignInResult) => new Response(callbackPage(r), { status: r.ok ? 200 : 400, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` } });
  app.post('/api/config/mcp-servers/:name/sign-in', async (c) => {
    if (!fromThisMachine(c)) return c.json({ error: 'an MCP server is signed in only on the machine running planestro: its provider sends the browser back to that machine' }, 403);
    const redirectUri = redirectUriFor(bind);
    if (!redirectUri) return c.json({ error: `this server listens on ${bind.host} only, and a sign-in comes back to localhost: start planestro on loopback or every interface to sign in` }, 400);
    try { return c.json(await signIns.start(c.req.param('name'), redirectUri)); } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  // Sign-out only takes a capability away, so a paired device may do it, as it may remove a server.
  app.post('/api/config/mcp-servers/:name/sign-out', async (c) => { try { const r = await signOut(store, c.req.param('name'), o); return c.json({ ...r, local: view(r.local) }); } catch (e) { return c.json({ error: (e as Error).message }, 400); } });
  app.get(OAUTH_CALLBACK_PATH, async (c) => {
    if (!fromThisMachine(c)) return page({ ok: false, error: 'A sign-in is finished on the machine running planestro.' });
    const q = (k: string) => c.req.query(k);
    const r = await signIns.finish({ state: q('state'), code: q('code'), error: q('error'), iss: q('iss') });
    if (r.ok) try { o.onSignedIn?.(r.name); } catch { /* the login is kept; the items are unblocked by hand */ }
    return page(r);
  });
}
