import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import YAML from 'yaml';
import { DataStore } from '../src/store/DataStore.ts';
import { MockEngine } from '../src/engine/MockEngine.ts';
import { apiRoutes } from '../src/routes/api.ts';
import { publicLocal, stateView } from '../src/routes/views.ts';
import { allowedHosts, requestGuard, OAUTH_CALLBACK_PATH } from '../src/guard.ts';
import { McpSignIns, mcpOAuthRoutes, mcpTurnAuth, mcpLogin, redirectUriFor, signOut, SIGN_IN_TTL_MS, FRESH_FOR_MS } from '../src/mcpOAuth.ts';
import { importCandidates, importMcpServers, putMcpServer, testMcpServer } from '../src/mcpServers.ts';
import { externalTools } from '../src/engine/sessions/externalTools.ts';
import { endedLoginHook, loginKeeper } from '../src/engine/sessions/LiveClaudePort.ts';
import type { McpServerSpec, TurnOptions } from '../src/engine/ports.ts';
import { makeFixture } from './helpers.ts';
import { fakeProvider, type FakeProvider } from './fakeOAuth.ts';

let store: DataStore; let provider: FakeProvider; let dataDir: string;
beforeEach(async () => { ({ dataDir } = makeFixture()); store = await DataStore.open(dataDir); provider = await fakeProvider(); });
afterEach(async () => { store.close(); await provider.close(); });

const REDIRECT = 'http://localhost:4300/oauth/callback';
const NAV = { host: 'localhost:4300', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
const yml = () => readFileSync(join(dataDir, 'planestro.local.yml'), 'utf8');
const oauthOf = (name = 'suno') => store.local.mcp_servers[name].oauth!;

function serve(o: { now?: () => number } = {}) {
  const signIns = new McpSignIns(store, o);
  const app = new Hono();
  app.use('*', requestGuard(allowedHosts('127.0.0.1')));
  mcpOAuthRoutes(app, store, signIns, { host: '127.0.0.1', port: 4300 }, publicLocal);
  app.route('/api', apiRoutes(store, new MockEngine(store, () => {})));
  const post = (path: string, headers: Record<string, string> = {}) => app.request(path, { method: 'POST', headers: { host: 'localhost:4300', 'content-type': 'application/json', ...headers }, body: '{}' });
  const callback = (back: URL | string, headers: Record<string, string> = NAV) => app.request(typeof back === 'string' ? back : back.pathname + back.search, { headers });
  /** Settings → Sign in, the user approving at the provider, and the browser coming back. */
  const signIn = async (name = 'suno') => {
    const started = await post(`/api/config/mcp-servers/${name}/sign-in`);
    const said = await started.json() as { url?: string; error?: string };
    if (!said.url) throw new Error(said.error ?? 'no url');
    return callback(provider.approve(said.url));
  };
  return { app, signIns, post, callback, signIn };
}
const addSuno = (extra: Record<string, unknown> = {}) => putMcpServer(store, 'suno', { url: provider.mcp, oauth: true, ...extra });
/** Make the login look `ms` old, with `left` ms before its token ends. */
const age = (ms: number, left?: number, name = 'suno') => {
  const s = store.local.mcp_servers[name]; const t = s.oauth!.tokens!;
  store.updateLocal({ mcp_servers: { ...store.local.mcp_servers, [name]: { ...s, oauth: { ...s.oauth, tokens: { ...t, obtained_at: new Date(Date.now() - ms).toISOString(), ...(left !== undefined ? { expires_at: new Date(Date.now() + left).toISOString() } : {}) } } } } });
};

describe('signing a worker MCP server in with OAuth (#526)', () => {
  it('discovers from the 401, registers a client, sends the browser with PKCE, state and the resource, and keeps the login where no page sees it', async () => {
    addSuno();
    const { app, post, callback } = serve();
    const started = await post('/api/config/mcp-servers/suno/sign-in');
    expect(started.status).toBe(200);
    const { url } = await started.json() as { url: string };
    // RFC 9728 by the 401's own pointer, then RFC 8414; one registration (RFC 7591), as a native app with the loopback redirect.
    expect(provider.hits.metadata).toEqual(['resource', 'server']);
    expect(provider.hits.register).toBe(1);
    expect([...provider.clients.values()][0].body).toMatchObject({ redirect_uris: [REDIRECT], application_type: 'native', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] });
    const q = new URL(url).searchParams;
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get('resource')).toBe(provider.mcp);                       // RFC 8707: the MCP server, as its metadata names it
    expect(q.get('redirect_uri')).toBe(REDIRECT);
    expect(q.get('scope')).toBe('songs offline_access');                // what the 401 asked for, plus a refresh token where one is offered
    // Nothing is signed in until the provider sends the browser back.
    expect(oauthOf().tokens).toBeUndefined();
    const back = await callback(provider.approve(url));
    expect(back.status).toBe(200);
    const html = await back.text();
    expect(html).toContain('Signed in to suno');
    expect(back.headers.get('content-security-policy')).toContain("default-src 'none'");
    // The fake checked the verifier against the challenge, the redirect URI and the resource before it gave a token.
    expect(provider.hits.token[0]).toMatchObject({ grant_type: 'authorization_code', redirect_uri: REDIRECT, resource: provider.mcp });
    expect(provider.hits.token[0].code_verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
    const t = oauthOf().tokens!;
    expect(t).toMatchObject({ issuer: provider.issuer, resource: provider.mcp, url: provider.mcp, scope: 'songs' });
    expect(t.access_token).toMatch(/^at-/); expect(t.refresh_token).toMatch(/^rt-/);
    expect(Date.parse(t.expires_at!) - Date.now()).toBeGreaterThan(3500_000);
    // On disk beside the server, in the 0600 machine-local file; never in what the page, the callback or the API gets.
    expect(YAML.parse(yml()).mcp_servers.suno.oauth.tokens.access_token).toBe(t.access_token);
    expect(statSync(join(dataDir, 'planestro.local.yml')).mode & 0o777).toBe(0o600);
    const secrets = [t.access_token, t.refresh_token!, oauthOf().registration!.client_id];
    const seen = [html, JSON.stringify(stateView(store, new MockEngine(store, () => {}), {})), await (await app.request('/api/config', { headers: { host: 'localhost:4300' } })).text(), JSON.stringify(publicLocal(store.local))];
    for (const text of seen) for (const secret of secrets) expect(text).not.toContain(secret);
    expect(publicLocal(store.local).mcp_servers.suno.oauth).toMatchObject({ tokens: { access_token: '(set)', refresh_token: '(set)', client_id: '(set)', issuer: provider.issuer, expires_at: t.expires_at }, registration: { client_id: '(set)', issuer: provider.issuer } });
    // Signing in again uses the client that was registered, for the same authorization server and redirect.
    await serve().signIn();
    expect(provider.hits.register).toBe(1);
  });

  it('a provider that registers no client: the sign-in says what to register, and a client id the user entered is used', async () => {
    provider.opts.registration = false;
    addSuno();
    const { post, signIn } = serve();
    const refused = await post('/api/config/mcp-servers/suno/sign-in');
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toMatch(new RegExp(`registers no client by itself: register an app there with the redirect URI ${REDIRECT.replace(/[/.]/g, '\\$&')}, then enter its client id`));
    provider.preRegister('app-123', REDIRECT, 'app-secret-xyz');
    putMcpServer(store, 'suno', { oauth: { client_id: 'app-123', client_secret: 'app-secret-xyz' } });
    expect((await signIn()).status).toBe(200);
    expect(provider.hits.register).toBe(0);
    expect(provider.hits.authorize.at(-1)!.client_id).toBe('app-123');
    expect(provider.hits.token.at(-1)).toMatchObject({ client_id: 'app-123', client_secret: 'app-secret-xyz' });
    expect(oauthOf().tokens!.client_id).toBe('app-123');
    expect(JSON.stringify(publicLocal(store.local))).not.toContain('app-secret-xyz');
    // Another client is another login.
    putMcpServer(store, 'suno', { oauth: { client_id: 'app-456' } });
    expect(oauthOf().tokens).toBeUndefined();
  });

  it('refuses a callback whose state it is not waiting for: unknown, used already, expired, or from another issuer', async () => {
    addSuno();
    let now = Date.now();
    const { post, callback } = serve({ now: () => now });
    const start = async () => provider.approve((await (await post('/api/config/mcp-servers/suno/sign-in')).json() as { url: string }).url);
    // A state nobody started: a page that sends the browser here with its own code gets nothing.
    const forged = await callback(`${OAUTH_CALLBACK_PATH}?code=attackers-code&state=${'A'.repeat(43)}`);
    expect(forged.status).toBe(400);
    expect(await forged.text()).toContain('not a sign-in planestro is waiting for');
    expect(provider.hits.token).toEqual([]);
    // The wrong state for a real code, then the right one: the pending sign-in is untouched by the forgery.
    const back = await start();
    const wrong = new URL(back.href); wrong.searchParams.set('state', 'B'.repeat(43));
    expect((await callback(wrong)).status).toBe(400);
    expect((await callback(back)).status).toBe(200);
    // Replayed: the state worked once.
    const replay = await callback(back);
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain('used already');
    expect(provider.hits.token.length).toBe(1);
    // Expired: ten minutes, then the code is never sent anywhere.
    const late = await start();
    now += SIGN_IN_TTL_MS + 1;
    const expired = await callback(late);
    expect(expired.status).toBe(400);
    expect(await expired.text()).toContain('took more than 10 minutes');
    expect(provider.hits.token.length).toBe(1);
    // RFC 9207: an answer naming another issuer, or none where one is promised, is not acted on, and its error text is not shown.
    const mixed = await start(); mixed.searchParams.set('iss', 'https://evil.example'); mixed.searchParams.set('error', 'look_here');
    const mix = await callback(mixed);
    expect(mix.status).toBe(400);
    expect(await mix.text()).not.toContain('look_here');
    const bare = await start(); bare.searchParams.delete('iss');
    expect((await callback(bare)).status).toBe(400);
    expect(provider.hits.token.length).toBe(1);
    // The user said no at the provider: said plainly, nothing kept; markup in the answer is never echoed.
    const denied = await start(); denied.searchParams.delete('code'); denied.searchParams.set('error', 'access_denied');
    expect(await (await callback(denied)).text()).toContain('answered access_denied');
    const script = await start(); script.searchParams.set('error', '<script>alert(1)</script>');
    expect(await (await callback(script)).text()).not.toContain('<script>');
  });

  it('refuses an authorization server it should not trust: no PKCE, a document for another issuer, an endpoint that is not https', async () => {
    addSuno();
    const { post } = serve();
    const why = async () => (await (await post('/api/config/mcp-servers/suno/sign-in')).json() as { error: string }).error;
    provider.opts.pkceInMetadata = false;
    expect(await why()).toContain('does not say it supports PKCE with S256');
    provider.opts.pkceInMetadata = true; provider.opts.issuerInMetadata = 'https://honest.example';
    expect(await why()).toContain('names another issuer');
    expect(provider.hits.register).toBe(0);
    // A remote server's OAuth endpoints are https or nothing: its metadata cannot point planestro at a service on this machine.
    putMcpServer(store, 'far', { url: 'http://mcp.example.test/mcp', oauth: true });
    expect((await (await post('/api/config/mcp-servers/far/sign-in')).json() as { error: string }).error).toContain('is not https');
    // Only an HTTP server signs in, and its Authorization header is the sign-in's.
    expect(() => putMcpServer(store, 'local', { command: 'uvx', oauth: true })).toThrow('only an HTTP server');
    expect(() => putMcpServer(store, 'suno', { headers: { Authorization: 'Bearer mine' } })).toThrow('gets that header from its sign-in');
    expect(() => putMcpServer(store, 'suno', { oauth: { tokens: { access_token: 'x' } } })).toThrow('not a field Settings sets');
  });

  it('the guard lets in only the callback navigation: every other cross-site request is still refused', async () => {
    addSuno();
    const { app, post, callback } = serve();
    const cross = (path: string, headers: Record<string, string>, method = 'GET') => app.request(path, { method, headers: { host: 'localhost:4300', ...headers } });
    expect((await cross('/api/state', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).status).toBe(403);
    expect((await cross('/api/config/mcp-servers/suno/sign-in', { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, 'POST')).status).toBe(403);
    expect((await cross(`${OAUTH_CALLBACK_PATH}/x`, NAV)).status).toBe(403);
    expect((await cross(OAUTH_CALLBACK_PATH, NAV, 'POST')).status).toBe(403);
    // Not a top-level navigation: a fetch, an image, a frame.
    expect((await cross(OAUTH_CALLBACK_PATH, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status).toBe(403);
    expect((await cross(OAUTH_CALLBACK_PATH, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' })).status).toBe(403);
    expect((await cross(OAUTH_CALLBACK_PATH, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' })).status).toBe(403);
    expect((await cross(OAUTH_CALLBACK_PATH, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    // The Host and Origin checks still stand for it (DNS rebinding, another site's form).
    expect((await app.request(OAUTH_CALLBACK_PATH, { headers: { ...NAV, host: 'attacker.example:4300' } })).status).toBe(403);
    expect((await cross(OAUTH_CALLBACK_PATH, { ...NAV, origin: 'https://evil.example' })).status).toBe(403);
    // And the navigation itself reaches a route that does nothing without a pending state.
    expect((await cross(OAUTH_CALLBACK_PATH, NAV)).status).toBe(400);
    // A sign-in is this machine's: a request a proxy relayed starts none, and finishes none.
    const relayed = await post('/api/config/mcp-servers/suno/sign-in', { 'x-forwarded-for': '203.0.113.9' });
    expect(relayed.status).toBe(403);
    const back = provider.approve((await (await post('/api/config/mcp-servers/suno/sign-in')).json() as { url: string }).url);
    expect(await (await callback(back, { ...NAV, 'x-forwarded-for': '203.0.113.9' })).text()).toContain('finished on the machine running planestro');
    expect(oauthOf().tokens).toBeUndefined();
    // A server on one address of the LAN has no loopback for the provider to come back to.
    expect(redirectUriFor({ host: '0.0.0.0', port: 4300 })).toBe(REDIRECT);
    expect(redirectUriFor({ host: '192.168.1.5', port: 4300 })).toBeUndefined();
  });
});

describe('a signed-in server for a turn (#526)', () => {
  it('renews the login in code before a turn, once for turns that start together, and keeps the rotated refresh token', async () => {
    addSuno();
    await serve().signIn();
    const first = oauthOf().tokens!;
    // Just signed in: nothing is asked.
    expect(await mcpTurnAuth(store, 'suno', { network: true })).toEqual({ authorization: `Bearer ${first.access_token}` });
    expect(provider.hits.token.length).toBe(1);
    age(FRESH_FOR_MS + 1000);
    const [a, b] = await Promise.all([mcpTurnAuth(store, 'suno', { network: true }), mcpTurnAuth(store, 'suno', { network: true })]);
    const next = oauthOf().tokens!;
    expect(next.access_token).not.toBe(first.access_token);
    expect(next.refresh_token).not.toBe(first.refresh_token);
    expect(a).toEqual({ authorization: `Bearer ${next.access_token}` }); expect(b).toEqual(a);
    // One refresh for both (a rotating refresh token is spent by its first use), with the resource it was issued for.
    expect(provider.hits.token.slice(1)).toEqual([expect.objectContaining({ grant_type: 'refresh_token', refresh_token: first.refresh_token, resource: provider.mcp })]);
    expect(next).toMatchObject({ issuer: first.issuer, client_id: first.client_id, resource: first.resource, url: first.url });
    // A dry run asks nobody.
    age(FRESH_FOR_MS + 1000);
    expect(await mcpTurnAuth(store, 'suno', { network: false })).toEqual({ authorization: `Bearer ${next.access_token}` });
    expect(provider.hits.token.length).toBe(2);
  });

  it('a login that is missing, refused or revoked is a reason in words, never a header; an unreachable authorization server is not the end of one', async () => {
    addSuno();
    expect(await mcpTurnAuth(store, 'suno', { network: true })).toEqual({ needs: 'it has not been signed in yet' });
    await serve().signIn();
    // The authorization server is down: the token still stands while its time lasts, and the login is kept.
    age(FRESH_FOR_MS + 1000);
    provider.opts.tokenStatus = 503;
    const standing = oauthOf().tokens!;
    expect(await mcpTurnAuth(store, 'suno', { network: true })).toEqual({ authorization: `Bearer ${standing.access_token}` });
    // …and once its time is up, the turn does not start on a dead token, but nothing is thrown away.
    age(FRESH_FOR_MS + 1000, -1000);
    const down = await mcpTurnAuth(store, 'suno', { network: true }) as { needs: string };
    expect(down.needs).toMatch(/could not be asked to renew the login .*has expired: unblock to try again/);
    expect(oauthOf().tokens!.refresh_token).toBe(standing.refresh_token);
    // Revoked at the provider: the refresh is refused, the login is over, and the reason is kept for the page.
    provider.opts.tokenStatus = undefined;
    provider.revoke(true);
    expect(await mcpTurnAuth(store, 'suno', { network: true })).toEqual({ needs: 'its authorization server refused to renew the login (invalid_grant)' });
    expect(oauthOf().tokens).toBeUndefined();
    expect(oauthOf().lapsed).toContain('invalid_grant');
    expect(oauthOf().registration).toBeDefined();      // the client stays for the next sign-in
    // A changed url never carries the login along.
    await serve().signIn();
    expect(oauthOf().lapsed).toBeUndefined();
    putMcpServer(store, 'suno', { url: provider.open });
    expect(oauthOf()).toEqual({});
  });

  it('with no refresh token, the server itself is asked: a 401 ends the login before the turn', async () => {
    provider.opts.refreshTokens = false;
    addSuno();
    await serve().signIn();
    expect(oauthOf().tokens!.refresh_token).toBeUndefined();
    age(FRESH_FOR_MS + 1000);
    expect(await mcpTurnAuth(store, 'suno', { network: true })).toEqual({ authorization: `Bearer ${oauthOf().tokens!.access_token}` });
    provider.revoke();
    expect(await mcpTurnAuth(store, 'suno', { network: true })).toEqual({ needs: 'the server no longer accepts its login (401)' });
    expect(oauthOf().tokens).toBeUndefined();
  });

  it('Test answers connected, needs sign-in, or not reached', async () => {
    addSuno();
    const test = (name: string) => testMcpServer(store.local.mcp_servers[name], 5000, { store, name });
    expect(await test('suno')).toEqual({ ok: false, needs_sign_in: true, error: 'it has not been signed in yet' });
    await serve().signIn();
    expect(await test('suno')).toEqual({ ok: true, tools: ['make_song'] });
    // The server stopped taking the token: renewed in code on the 401, and the test passes on the new one.
    const before = oauthOf().tokens!.access_token;
    provider.revoke();
    expect(await test('suno')).toEqual({ ok: true, tools: ['make_song'] });
    expect(oauthOf().tokens!.access_token).not.toBe(before);
    // Revoked for good: needs sign-in, and the login is over.
    provider.revoke(true);
    expect(await test('suno')).toMatchObject({ ok: false, needs_sign_in: true, error: expect.stringContaining('refused to renew the login') });
    expect(oauthOf().tokens).toBeUndefined();
    // A server with no OAuth that answers 401 is one to sign in, not one that is down…
    putMcpServer(store, 'plain', { url: provider.mcp });
    expect(await test('plain')).toMatchObject({ ok: false, needs_sign_in: true, error: expect.stringContaining('turn that on') });
    putMcpServer(store, 'keyed', { url: provider.mcp, headers: { Authorization: 'Bearer wrong-key-1234' } });
    const keyed = await test('keyed');
    expect(keyed).toMatchObject({ ok: false, needs_sign_in: true, error: expect.stringContaining('refused the Authorization header') });
    expect(JSON.stringify(keyed)).not.toContain('wrong-key-1234');
    // …and one that does not answer is not reached.
    putMcpServer(store, 'gone', { url: 'http://127.0.0.1:9/mcp', oauth: true });
    store.updateLocal({ mcp_servers: { ...store.local.mcp_servers, gone: { ...store.local.mcp_servers.gone, oauth: { tokens: { access_token: 'at-x', obtained_at: new Date().toISOString(), issuer: provider.issuer, client_id: 'c', resource: 'http://127.0.0.1:9/mcp', url: 'http://127.0.0.1:9/mcp' } } } } });
    const gone = await test('gone');
    expect(gone.ok).toBe(false);
    expect((gone as { needs_sign_in?: boolean }).needs_sign_in).toBeUndefined();
    // Through the API, the same three answers.
    const api = apiRoutes(store, new MockEngine(store, () => {}));
    expect(await (await api.request('/config/mcp-servers/plain/test', { method: 'POST' })).json()).toMatchObject({ ok: false, needs_sign_in: true });
  });

  it('Import brings a server that asks for a login across as one to sign in, not as a header-less one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'planestro-oauth-home-'));
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: {
      suno: { type: 'http', url: provider.mcp },                                              // how Claude Code keeps an OAuth server: a bare url, its tokens elsewhere
      open: { type: 'http', url: provider.open },                                             // needs no login
      sentry: { type: 'http', url: 'http://127.0.0.1:9/mcp', oauth: { clientId: 'pre-registered', callbackPort: 8080 } },
      keyed: { type: 'http', url: provider.mcp, headers: { Authorization: 'Bearer claude-secret-9' } },
    } }));
    const at = { home, codexHome: join(home, '.codex') };
    const found = importCandidates(store, at);
    expect(found.find((c) => c.name === 'sentry')).toMatchObject({ oauth: true, note: expect.stringContaining('signs in with OAuth') });
    expect(found.find((c) => c.name === 'suno')!.note).toContain('asked when it is imported');
    expect(found.find((c) => c.name === 'keyed')!.note).toBeUndefined();
    const r = await importMcpServers(store, {}, at);
    expect(r.added.sort()).toEqual(['keyed', 'open', 'sentry', 'suno']);
    expect(r.needs_sign_in.sort()).toEqual(['sentry', 'suno']);
    expect(store.local.mcp_servers.suno).toMatchObject({ url: provider.mcp, oauth: {}, source: '~/.claude.json' });
    expect(store.local.mcp_servers.sentry.oauth).toEqual({ client_id: 'pre-registered' });
    expect(store.local.mcp_servers.open.oauth).toBeUndefined();
    expect(store.local.mcp_servers.keyed.oauth).toBeUndefined();
    // Asked without credentials, and never with another server's key.
    expect(provider.hits.mcp.filter((h) => h.auth).length).toBe(0);
    expect(await mcpTurnAuth(store, 'suno', { network: true })).toEqual({ needs: 'it has not been signed in yet' });
  });
});

describe('signing out ends the login, here and at the provider (#526)', () => {
  const ask = (token: string) => fetch(provider.mcp, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then((r) => r.status);

  it('deletes the login first, then revokes the refresh token and the access token at the provider (RFC 7009)', async () => {
    addSuno();
    const { app, signIn } = serve();
    await signIn();
    const was = oauthOf().tokens!;
    expect(await ask(was.access_token)).toBe(200);
    // From a paired device too (a proxy's request): signing out only takes a capability away.
    const r = await app.request('/api/config/mcp-servers/suno/sign-out', { method: 'POST', headers: { host: 'localhost:4300', 'x-forwarded-for': '192.168.1.20' } });
    const body = await r.text(); const said = JSON.parse(body) as { revoked: string; said: string };
    expect(r.status).toBe(200);
    expect(said).toMatchObject({ revoked: 'yes', said: `suno is signed out, and its login is revoked at ${new URL(provider.base).host}.` });
    for (const secret of [was.access_token, was.refresh_token!]) expect(body).not.toContain(secret);
    expect(oauthOf().tokens).toBeUndefined();
    expect(oauthOf().lapsed).toContain('it was signed out (and revoked at');
    expect(oauthOf().registration).toBeDefined();
    expect(provider.hits.revoke).toEqual([{ token: was.refresh_token, token_type_hint: 'refresh_token', client_id: was.client_id }, { token: was.access_token, token_type_hint: 'access_token', client_id: was.client_id }]);
    // The provider no longer takes the old token, nor renews from the old refresh token.
    expect(await ask(was.access_token)).toBe(401);
    expect(await mcpTurnAuth(store, 'suno', { network: true })).toEqual({ needs: expect.stringContaining('it was signed out') });
    // Signing out twice says so, and asks nobody.
    expect(await signOut(store, 'suno')).toMatchObject({ said: 'suno was not signed in.' });
    expect(provider.hits.revoke.length).toBe(2);
  });

  it('a provider that cannot revoke is said plainly, on the answer and on the card: the login is gone here either way', async () => {
    addSuno();
    await serve().signIn();
    provider.opts.revocation = false;
    const none = await signOut(store, 'suno');
    expect(none).toMatchObject({ revoked: 'no_endpoint', said: expect.stringMatching(/suno is signed out here; 127\.0\.0\.1:\d+ has no revocation endpoint, so the token may stay valid there until it expires\./) });
    expect(oauthOf().tokens).toBeUndefined();
    expect(oauthOf().lapsed).toMatch(/signed out here; .* has no revocation endpoint, so the token may stay valid there until it expires/);
    expect(JSON.stringify(publicLocal(store.local).mcp_servers.suno.oauth)).toContain('no revocation endpoint');
    expect(provider.hits.revoke).toEqual([]);
    // The endpoint is there and fails: the same, with what it answered.
    provider.opts.revocation = true; provider.opts.revocationStatus = 503;
    await serve().signIn();
    const was = oauthOf().tokens!;
    const failed = await signOut(store, 'suno');
    expect(failed).toMatchObject({ revoked: 'failed', said: expect.stringContaining('could not be asked to revoke the login (it answered 503), so the token may stay valid there until it expires') });
    expect(JSON.stringify(failed)).not.toContain(was.refresh_token);
    expect(oauthOf().tokens).toBeUndefined();
    expect(oauthOf().lapsed).toContain('could not be asked to revoke it');
    // A client with a secret authenticates the revocation as it does the token request.
    provider.opts.revocationStatus = undefined;
    provider.preRegister('app-123', REDIRECT, 'app-secret-xyz');
    putMcpServer(store, 'suno', { oauth: { client_id: 'app-123', client_secret: 'app-secret-xyz' } });
    await serve().signIn();
    expect(await signOut(store, 'suno')).toMatchObject({ revoked: 'yes' });
    expect(provider.hits.revoke.at(-1)).toMatchObject({ client_id: 'app-123', client_secret: 'app-secret-xyz' });
  });

  it('a Claude session: a call on an ended login is refused by the hook before any permission rule is read', async () => {
    const refused: string[] = [];
    const hook = endedLoginHook((tool) => (tool.startsWith('mcp__suno__') ? 'suno was signed out' : undefined), (id, server) => refused.push(`${id}:${server}`));
    const pre = (tool_name: string) => hook({ hook_event_name: 'PreToolUse', tool_name, tool_input: {}, tool_use_id: 'tu-1' } as never, 'tu-1', { signal: new AbortController().signal });
    expect(await pre('mcp__suno__make_song')).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'suno was signed out' } });
    expect(refused).toEqual(['tu-1:suno']);
    expect(await pre('mcp__sounds__make')).toEqual({ continue: true });
    expect(await pre('Bash')).toEqual({ continue: true });
    expect(await pre('mcp__planestro__report_done')).toEqual({ continue: true });
  });
});

describe('handing the login to the runners (#526)', () => {
  const turn = (extra: Partial<TurnOptions> = {}) => ({ phase: 'implement', onPermission: async () => ({ action: 'allow' }), ...extra }) as unknown as TurnOptions;

  it('the Codex bridge sends the token itself, renews it under a running turn, and says in words when the login is over', async () => {
    addSuno();
    await serve().signIn();
    const first = oauthOf().tokens!.access_token;
    const settled: { ok: boolean; error?: string; lost?: boolean }[] = [];
    // The spec carries the header the turn started with; the bridge reads the store's token on every request.
    const bridge = await externalTools(turn({ mcpServers: { suno: { type: 'http', url: provider.mcp, headers: { Authorization: `Bearer ${first}` } } }, mcpLogins: { suno: mcpLogin(store, 'suno') }, onMcpResult: (r) => { settled.push(r); return undefined; } }));
    try {
      expect(bridge.tools.map((t) => t.name)).toEqual(['suno__make_song']);
      expect(JSON.stringify(bridge.tools)).not.toContain(first);
      expect(await bridge.tools[0].handler({ prompt: 'a sea shanty' })).toBe(`a song, sung with Bearer ${first}`);
      // The token is about to end mid-turn: renewed before the call, by code.
      age(60_000, 30_000);
      const sung = await bridge.tools[0].handler({ prompt: 'another' });
      const second = oauthOf().tokens!.access_token;
      expect(second).not.toBe(first);
      expect(sung).toBe(`a song, sung with Bearer ${second}`);
      // The server stops taking it (no expiry said): the 401 is answered with a renewal and the call is made again.
      provider.revoke();
      const again = await bridge.tools[0].handler({ prompt: 'a third' });
      expect(again).toBe(`a song, sung with Bearer ${oauthOf().tokens!.access_token}`);
      expect(oauthOf().tokens!.access_token).not.toBe(second);
      expect(provider.hits.calls).toBe(3);
      // Revoked for good: the call fails in words, is not counted as lost, and the login is over for the next turn.
      provider.revoke(true);
      await expect(bridge.tools[0].handler({ prompt: 'a fourth' })).rejects.toThrow(/suno's login ended during this turn \(the server refused it \(401\)\)\. It needs signing in again \(Settings → MCP servers\)/);
      expect(settled.at(-1)).toMatchObject({ ok: false, error: expect.stringContaining('needs signing in again') });
      expect(settled.at(-1)!.lost).toBeUndefined();
      expect(provider.hits.calls).toBe(3);
      expect(await mcpTurnAuth(store, 'suno', { network: true })).toEqual({ needs: expect.stringContaining('refused to renew the login') });
    } finally { await bridge.close(); }
  });

  it('a Claude session is handed the renewed header before the call that needs it, and only then', async () => {
    addSuno();
    await serve().signIn();
    const first = `Bearer ${oauthOf().tokens!.access_token}`;
    const handed: Record<string, McpServerSpec>[] = [];
    const servers: Record<string, McpServerSpec> = { suno: { type: 'http', url: provider.mcp, headers: { Authorization: first, 'x-team': 'hh' } }, sounds: { command: 'uvx', args: ['sounds'] } };
    const keep = loginKeeper({ mcpServers: servers, mcpLogins: { suno: mcpLogin(store, 'suno') } }, async (s) => { handed.push(s); return {}; });
    // The token it started with is current: nothing is handed over, and a server with no login is not looked at.
    expect(await keep('suno')).toBeUndefined(); expect(await keep('sounds')).toBeUndefined();
    expect(handed).toEqual([]);
    // About to end: renewed in code, and every server handed over again with the new header (the others as they were).
    age(60_000, 30_000);
    expect(await Promise.all([keep('suno'), keep('suno')])).toEqual([undefined, undefined]);
    const second = `Bearer ${oauthOf().tokens!.access_token}`;
    expect(second).not.toBe(first);
    expect(handed).toEqual([{ suno: { type: 'http', url: provider.mcp, headers: { Authorization: second, 'x-team': 'hh' } }, sounds: servers.sounds }]);
    expect(provider.hits.token.filter((t) => t.grant_type === 'refresh_token').length).toBe(1);
    // Another turn renewed it meanwhile: the header this session holds is stale, and it is handed the store's.
    age(FRESH_FOR_MS + 1000);
    await mcpTurnAuth(store, 'suno', { network: true });
    expect(await keep('suno')).toBeUndefined();
    expect((handed.at(-1)!.suno as { headers: Record<string, string> }).headers.Authorization).toBe(`Bearer ${oauthOf().tokens!.access_token}`);
    expect(handed.length).toBe(2);
    // The login is over: the call is refused in words before it is judged or counted, and the server is taken out of the
    // session, so the CLI no longer holds its header (once: a second call hands nothing over).
    age(60_000, 30_000);
    provider.revoke(true);
    expect(await keep('suno')).toMatch(/suno's login ended during this turn \(it is not signed in\)\. It needs signing in again/);
    expect(handed.length).toBe(3);
    expect(handed.at(-1)).toEqual({ sounds: servers.sounds });
    expect(await keep('suno')).toContain('login ended');
    expect(handed.length).toBe(3);
    // Signed in again under the same turn: the server comes back with the new header.
    await serve().signIn();
    expect(await keep('suno')).toBeUndefined();
    expect(handed.at(-1)).toEqual({ sounds: servers.sounds, suno: { type: 'http', url: provider.mcp, headers: { Authorization: `Bearer ${oauthOf().tokens!.access_token}`, 'x-team': 'hh' } } });
    // A hand-over the session did not take is said, not hidden.
    const failing = loginKeeper({ mcpServers: servers, mcpLogins: { suno: mcpLogin(store, 'suno') } }, async () => ({ errors: { suno: 'connect ECONNREFUSED' } }));
    expect(await failing('suno')).toContain('could not reconnect to it (connect ECONNREFUSED)');
  });
});
