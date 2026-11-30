/**
 * An OAuth authorization server and a protected MCP server in one process, on a loopback port (#526): what a sign-in is
 * tested against, since nothing here may reach a real provider. It checks what a real one checks (the registered
 * redirect URI, PKCE with S256, a code used once, the `resource`), and counts what it was asked.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

interface Code { clientId: string; redirectUri: string; challenge: string; resource: string | null; scope: string | null }
export interface FakeProvider {
  /** `http://127.0.0.1:<port>`: the MCP server is at `/mcp`, an open one (no login) at `/open`, the authorization server's issuer at `/as`. */
  base: string; mcp: string; open: string; issuer: string;
  /** What it was asked, by kind. */
  hits: { register: number; revoke: Record<string, string>[]; authorize: Record<string, string>[]; token: Record<string, string>[]; metadata: string[]; mcp: { method: string; auth?: string }[]; calls: number };
  clients: Map<string, { redirect_uris: string[]; body: Record<string, unknown> }>;
  /** Knobs: no registration endpoint, a token endpoint that fails with a status, whether `iss` is sent back, the token lifetime. */
  opts: { registration: boolean; /** A revocation endpoint (RFC 7009) in the metadata; `revocationStatus` makes it fail. */ revocation: boolean; revocationStatus?: number; tokenStatus?: number; iss: boolean | string; expiresIn?: number; refreshTokens: boolean; pkceInMetadata: boolean; issuerInMetadata?: string };
  /** The user at the provider's page, approving: checks the request as a provider would and answers where the browser is sent back. */
  approve(authorizationUrl: string): URL;
  /** Every access token stops working (the refresh tokens too with `all`): the login was revoked at the provider. */
  revoke(all?: boolean): void;
  /** A client the provider knows without registration, with this redirect URI. */
  preRegister(clientId: string, redirectUri: string, secret?: string): void;
  close(): Promise<void>;
}

const body = (req: IncomingMessage) => new Promise<string>((done) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => done(b)); });

export async function fakeProvider(): Promise<FakeProvider> {
  const access = new Set<string>(), refresh = new Map<string, { clientId: string; resource: string | null }>(), codes = new Map<string, Code>(), secrets = new Map<string, string>();
  const p = { hits: { register: 0, revoke: [], authorize: [], token: [], metadata: [], mcp: [], calls: 0 }, clients: new Map(), opts: { registration: true, revocation: true, iss: true, refreshTokens: true, pkceInMetadata: true } } as unknown as FakeProvider;
  const mint = (clientId: string, resource: string | null) => {
    const a = `at-${randomBytes(12).toString('hex')}`; access.add(a);
    const r = p.opts.refreshTokens ? `rt-${randomBytes(12).toString('hex')}` : undefined;
    if (r) refresh.set(r, { clientId, resource });
    return { access_token: a, token_type: 'Bearer', ...(p.opts.expiresIn !== undefined ? { expires_in: p.opts.expiresIn } : { expires_in: 3600 }), ...(r ? { refresh_token: r } : {}), scope: 'songs' };
  };
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', p.base);
    const json = (status: number, v: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(v)); };
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') { p.hits.metadata.push('resource'); return json(200, { resource: p.mcp, authorization_servers: [p.issuer], scopes_supported: ['songs', 'library'] }); }
    if (url.pathname === '/.well-known/oauth-authorization-server/as') {
      p.hits.metadata.push('server');
      return json(200, { issuer: p.opts.issuerInMetadata ?? p.issuer, authorization_endpoint: `${p.issuer}/authorize`, token_endpoint: `${p.issuer}/token`, ...(p.opts.registration ? { registration_endpoint: `${p.issuer}/register` } : {}), ...(p.opts.revocation ? { revocation_endpoint: `${p.issuer}/revoke` } : {}),
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post'], scopes_supported: ['songs', 'library', 'offline_access'],
        ...(p.opts.pkceInMetadata ? { code_challenge_methods_supported: ['S256'] } : {}), ...(p.opts.iss === true ? { authorization_response_iss_parameter_supported: true } : {}) });
    }
    if (url.pathname === '/as/register' && req.method === 'POST') {
      p.hits.register++;
      const b = JSON.parse(await body(req)) as { redirect_uris: string[] };
      const id = `client-${randomBytes(6).toString('hex')}`;
      p.clients.set(id, { redirect_uris: b.redirect_uris, body: b as never });
      return json(201, { ...b, client_id: id });
    }
    // The provider's page, for a real browser: it approves at once and sends the browser back, as `approve` does for a test.
    if (url.pathname === '/as/authorize' && req.method === 'GET') {
      try { res.writeHead(302, { location: p.approve(url.href).href }); return res.end(); } catch (e) { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end((e as Error).message); }
    }
    // RFC 7009: revoking a refresh token ends its grant, access tokens and all (one user, one grant per token here).
    if (url.pathname === '/as/revoke' && req.method === 'POST') {
      const f = Object.fromEntries(new URLSearchParams(await body(req)));
      p.hits.revoke.push(f);
      if (p.opts.revocationStatus) { res.writeHead(p.opts.revocationStatus); return res.end(); }
      if (refresh.delete(f.token)) access.clear(); else access.delete(f.token);
      res.writeHead(200); return res.end();
    }
    if (url.pathname === '/as/token' && req.method === 'POST') {
      const f = Object.fromEntries(new URLSearchParams(await body(req)));
      p.hits.token.push(f);
      if (p.opts.tokenStatus) { res.writeHead(p.opts.tokenStatus, { 'content-type': 'text/plain' }); return res.end('upstream is down'); }
      const refuse = (error: string) => json(400, { error, error_description: `refused: ${error}` });
      if (secrets.has(f.client_id) && secrets.get(f.client_id) !== f.client_secret) return refuse('invalid_client');
      if (f.grant_type === 'authorization_code') {
        const c = codes.get(f.code); codes.delete(f.code);
        if (!c || c.clientId !== f.client_id || c.redirectUri !== f.redirect_uri) return refuse('invalid_grant');
        if (createHash('sha256').update(f.code_verifier ?? '').digest('base64url') !== c.challenge) return refuse('invalid_grant');
        if ((f.resource ?? null) !== c.resource) return refuse('invalid_target');
        return json(200, mint(c.clientId, c.resource));
      }
      if (f.grant_type === 'refresh_token') {
        const r = refresh.get(f.refresh_token); refresh.delete(f.refresh_token);   // rotated: spent by its first use
        if (!r || r.clientId !== f.client_id) return refuse('invalid_grant');
        return json(200, mint(r.clientId, r.resource));
      }
      return refuse('unsupported_grant_type');
    }
    if (url.pathname === '/mcp' || url.pathname === '/open') {
      const auth = req.headers.authorization;
      p.hits.mcp.push({ method: req.method ?? '', ...(auth ? { auth } : {}) });
      if (url.pathname === '/mcp' && !(auth?.startsWith('Bearer ') && access.has(auth.slice(7)))) {
        res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${p.base}/.well-known/oauth-protected-resource/mcp", scope="songs"`, 'content-type': 'text/plain' });
        return res.end('unauthorized');
      }
      if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
      const m = JSON.parse(await body(req)) as { id?: number; method: string; params?: { protocolVersion?: string; name?: string } };
      if (m.id === undefined) { res.writeHead(202); return res.end(); }
      const result = m.method === 'initialize' ? { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-songs', version: '1' } }
        : m.method === 'tools/list' ? { tools: [{ name: 'make_song', description: 'Make a song', inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } } }] }
        : m.method === 'tools/call' ? (p.hits.calls++, { content: [{ type: 'text', text: `a song, sung with ${auth ?? 'no login'}` }] })
        : {};
      return json(200, { jsonrpc: '2.0', id: m.id, result });
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((up) => server.listen(0, '127.0.0.1', up));
  p.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  p.mcp = `${p.base}/mcp`; p.open = `${p.base}/open`; p.issuer = `${p.base}/as`;
  p.approve = (authorizationUrl) => {
    const u = new URL(authorizationUrl), q = u.searchParams;
    if (`${u.origin}${u.pathname}` !== `${p.issuer}/authorize`) throw new Error(`not this provider's page: ${authorizationUrl}`);
    p.hits.authorize.push(Object.fromEntries(q));
    const client = p.clients.get(q.get('client_id') ?? '');
    if (!client) throw new Error('unknown client');
    if (!client.redirect_uris.includes(q.get('redirect_uri') ?? '')) throw new Error('redirect_uri is not registered');
    if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) throw new Error('no PKCE S256 challenge');
    if (!q.get('state')) throw new Error('no state');
    const code = `code-${randomBytes(8).toString('hex')}`;
    codes.set(code, { clientId: q.get('client_id')!, redirectUri: q.get('redirect_uri')!, challenge: q.get('code_challenge')!, resource: q.get('resource'), scope: q.get('scope') });
    const back = new URL(q.get('redirect_uri')!);
    back.searchParams.set('code', code); back.searchParams.set('state', q.get('state')!);
    if (p.opts.iss) back.searchParams.set('iss', p.opts.iss === true ? p.issuer : p.opts.iss);
    return back;
  };
  p.revoke = (all) => { access.clear(); if (all) refresh.clear(); };
  p.preRegister = (clientId, redirectUri, secret) => { p.clients.set(clientId, { redirect_uris: [redirectUri], body: {} }); if (secret) secrets.set(clientId, secret); };
  p.close = () => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); });
  return p;
}
