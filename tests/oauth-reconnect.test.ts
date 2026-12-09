import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { env as workersEnv } from 'cloudflare:workers';

const ORIGIN = 'https://mcp.upstox.com';
const CLIENT_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const UPSTOX_TOKEN_URL = 'https://api.upstox.com/v2/login/authorization/token';
const UPSTOX_PROFILE_URL = 'https://api.upstox.com/v2/user/profile';

class MemoryKV {
  store = new Map<string, string>();
  async get(key: string, opts?: { type?: string } | string) {
    const value = this.store.get(key);
    if (value === undefined) return null;
    const type = typeof opts === 'string' ? opts : opts?.type;
    return type === 'json' ? JSON.parse(value) : value;
  }
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list(opts: { prefix?: string } = {}) {
    const keys = [...this.store.keys()]
      .filter((name) => !opts.prefix || name.startsWith(opts.prefix))
      .sort()
      .map((name) => ({ name }));
    return { keys, list_complete: true, cursor: '' };
  }
}

const executionContext = () => ({ waitUntil: () => {}, passThroughOnException: () => {}, props: {} }) as any;

// IST is UTC+05:30 with no DST.
const ist = (date: string, time: string) => new Date(`${date}T${time}+05:30`);

async function loadWorker() {
  vi.resetModules();
  return (await import('../src/index')).default;
}

const pkce = () => {
  const verifier = 'v'.repeat(64);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

function mockUpstox(profileStatus = 200) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === UPSTOX_TOKEN_URL) {
      return new Response(JSON.stringify({ access_token: 'upstox-at', user_id: 'AB1234', user_name: 'Test', email: '' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith(UPSTOX_PROFILE_URL)) {
      return new Response(JSON.stringify({ status: 'success', data: { user_id: 'AB1234' } }), { status: profileStatus });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** Runs the full browser + client side of an MCP OAuth connect against the worker. */
async function connect(worker: any, env: any) {
  const call = (req: Request) => worker.fetch(req, env, executionContext());

  const registration = await call(new Request(`${ORIGIN}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [CLIENT_REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  }));
  const { client_id: clientId } = (await registration.json()) as { client_id: string };

  const { verifier, challenge } = pkce();
  const authorizeUrl = new URL(`${ORIGIN}/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CLIENT_REDIRECT,
    state: 'client-state',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: `${ORIGIN}/mcp`,
  }).toString();
  const toUpstox = await call(new Request(authorizeUrl));
  expect(toUpstox.status).toBe(302);
  const upstoxState = new URL(toUpstox.headers.get('location')!).searchParams.get('state')!;

  const back = await call(new Request(`${ORIGIN}/callback?code=upstox-code&state=${upstoxState}`));
  expect(back.status).toBe(302);
  const code = new URL(back.headers.get('location')!).searchParams.get('code')!;

  const tokenResponse = await call(new Request(`${ORIGIN}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: CLIENT_REDIRECT,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }).toString(),
  }));
  expect(tokenResponse.status).toBe(200);
  const tokens = (await tokenResponse.json()) as { access_token: string; refresh_token: string; expires_in: number };
  return { clientId, tokens, call };
}

/** Registers a client and runs /authorize, returning the state Upstox would send back to /callback. */
async function startSignIn(call: (req: Request) => Promise<Response>) {
  const registration = await call(new Request(`${ORIGIN}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [CLIENT_REDIRECT], token_endpoint_auth_method: 'none' }),
  }));
  const { client_id: clientId } = (await registration.json()) as { client_id: string };
  const authorizeUrl = new URL(`${ORIGIN}/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: CLIENT_REDIRECT, state: 's',
    code_challenge: pkce().challenge, code_challenge_method: 'S256',
  }).toString();
  const toUpstox = await call(new Request(authorizeUrl));
  return new URL(toUpstox.headers.get('location')!).searchParams.get('state')!;
}

const refreshRequest = (clientId: string, refreshToken: string) =>
  new Request(`${ORIGIN}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }).toString(),
  });

const mcpRequest = (accessToken: string, body: unknown) =>
  new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  });

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };
const callGetProfile = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get-profile', arguments: {} } };

describe('OAuth reconnect behaviour (CE-998)', () => {
  let env: { OAUTH_KV: MemoryKV; UPSTOX_CLIENT_ID: string; UPSTOX_CLIENT_SECRET: string };

  beforeEach(() => {
    env = { OAUTH_KV: new MemoryKV(), UPSTOX_CLIENT_ID: 'upstox-client', UPSTOX_CLIENT_SECRET: 'upstox-secret' };
    Object.assign(workersEnv, env);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('issues access tokens that expire at the next 03:30 IST from issue time, not from worker start', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ist('2026-12-08', '03:29:30'));
    const worker = await loadWorker();

    vi.setSystemTime(ist('2026-12-08', '10:00:00'));
    mockUpstox();
    const { tokens } = await connect(worker, env);

    const expected = (ist('2026-12-09', '03:30:00').getTime() - ist('2026-12-08', '10:00:00').getTime()) / 1000;
    expect(tokens.expires_in).toBe(expected);
  });

  it('answers /mcp with 401 invalid_token and revokes the grant once the Upstox session is gone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ist('2026-12-08', '10:00:00'));
    mockUpstox();
    const worker = await loadWorker();
    const { clientId, tokens, call } = await connect(worker, env);
    vi.setSystemTime(ist('2026-12-08', '10:05:00'));

    for (const key of [...env.OAUTH_KV.store.keys()].filter((k) => k.startsWith('session:'))) {
      env.OAUTH_KV.store.delete(key);
    }

    const res = await call(mcpRequest(tokens.access_token, initialize));
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
    expect(res.headers.get('WWW-Authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);

    const refresh = await call(refreshRequest(clientId, tokens.refresh_token));
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('forces re-authentication after Upstox rejects the stored access token', async () => {
    mockUpstox(401);
    const worker = await loadWorker();
    const { tokens, call } = await connect(worker, env);

    const toolCall = await call(mcpRequest(tokens.access_token, callGetProfile));
    expect(toolCall.status).toBe(200);
    const body = (await toolCall.json()) as { result: { isError: boolean } };
    expect(body.result.isError).toBe(true);

    const next = await call(mcpRequest(tokens.access_token, initialize));
    expect(next.status).toBe(401);
  });

  it('keeps serving /mcp while the Upstox session is valid', async () => {
    mockUpstox();
    const worker = await loadWorker();
    const { tokens, call } = await connect(worker, env);

    const res = await call(mcpRequest(tokens.access_token, initialize));
    expect(res.status).toBe(200);
  });

  it('does not revoke a fresh sign-in whose session write is not visible yet', async () => {
    mockUpstox();
    const worker = await loadWorker();
    const { clientId, tokens, call } = await connect(worker, env);

    for (const key of [...env.OAUTH_KV.store.keys()].filter((k) => k.startsWith('session:'))) {
      env.OAUTH_KV.store.delete(key);
    }

    expect((await call(mcpRequest(tokens.access_token, initialize))).status).toBe(200);
    expect((await call(refreshRequest(clientId, tokens.refresh_token))).status).toBe(200);
  });

  it('answers 503 and keeps the grant when the session store fails', async () => {
    mockUpstox();
    const worker = await loadWorker();
    const { clientId, tokens, call } = await connect(worker, env);

    const realGet = env.OAUTH_KV.get.bind(env.OAUTH_KV);
    const spy = vi.spyOn(env.OAUTH_KV, 'get').mockImplementation(async (key: string, opts?: any) => {
      if (key.startsWith('session:')) throw new Error('KV unavailable');
      return realGet(key, opts);
    });
    expect((await call(mcpRequest(tokens.access_token, initialize))).status).toBe(503);
    spy.mockRestore();

    expect((await call(refreshRequest(clientId, tokens.refresh_token))).status).toBe(200);
  });

  it('does not revoke a fresh sign-in when a tool call cannot see the session yet', async () => {
    mockUpstox();
    const worker = await loadWorker();
    const { clientId, tokens, call } = await connect(worker, env);

    for (const key of [...env.OAUTH_KV.store.keys()].filter((k) => k.startsWith('session:'))) {
      env.OAUTH_KV.store.delete(key);
    }

    const toolCall = await call(mcpRequest(tokens.access_token, callGetProfile));
    expect(toolCall.status).toBe(200);
    expect(((await toolCall.json()) as { result: { isError: boolean } }).result.isError).toBe(true);
    expect([...env.OAUTH_KV.store.keys()].some((k) => k.startsWith('session-revoked:'))).toBe(false);

    expect((await call(mcpRequest(tokens.access_token, initialize))).status).toBe(200);
    expect((await call(refreshRequest(clientId, tokens.refresh_token))).status).toBe(200);
  });

  it('does not revoke the sign-in when a tool call hits a session store error', async () => {
    mockUpstox();
    const worker = await loadWorker();
    const { clientId, tokens, call } = await connect(worker, env);

    const realGet = env.OAUTH_KV.get.bind(env.OAUTH_KV);
    let sessionReads = 0;
    const spy = vi.spyOn(env.OAUTH_KV, 'get').mockImplementation(async (key: string, opts?: any) => {
      // Let the /mcp entry check through, then fail the tool's own lookup.
      if (key.startsWith('session:') && sessionReads++ >= 1) throw new Error('KV unavailable');
      return realGet(key, opts);
    });
    const toolCall = await call(mcpRequest(tokens.access_token, callGetProfile));
    spy.mockRestore();

    expect(((await toolCall.json()) as { result: { isError: boolean } }).result.isError).toBe(true);
    expect(env.OAUTH_KV.store.has([...env.OAUTH_KV.store.keys()].find((k) => k.startsWith('session:'))!)).toBe(true);
    expect([...env.OAUTH_KV.store.keys()].some((k) => k.startsWith('session-revoked:'))).toBe(false);
    expect((await call(mcpRequest(tokens.access_token, initialize))).status).toBe(200);
    expect((await call(refreshRequest(clientId, tokens.refresh_token))).status).toBe(200);
  });

  it('answers a malformed /callback with 400 instead of crashing', async () => {
    mockUpstox();
    const worker = await loadWorker();
    const call = (req: Request) => worker.fetch(req, env, executionContext());

    expect((await call(new Request(`${ORIGIN}/callback?code=abc`))).status).toBe(400);
    expect((await call(new Request(`${ORIGIN}/callback?code=abc&state=not-base64!`))).status).toBe(400);
    expect((await call(new Request(`${ORIGIN}/callback`))).status).toBe(400);
    expect((await call(new Request(`${ORIGIN}/callback?error=access_denied&state=x`))).status).toBe(400);

    const injected = await call(new Request(`${ORIGIN}/callback?error=x&error_description=${encodeURIComponent('Call 0000 to verify')}`));
    expect(injected.status).toBe(400);
    expect(await injected.text()).not.toContain('Call 0000');
  });

  it('serves a repeated /callback for the same Upstox code from the first result', async () => {
    const fetchMock = mockUpstox();
    const worker = await loadWorker();
    const call = (req: Request) => worker.fetch(req, env, executionContext());

    const upstoxState = await startSignIn(call);

    const callbackUrl = `${ORIGIN}/callback?code=upstox-code&state=${encodeURIComponent(upstoxState)}`;
    const first = await call(new Request(callbackUrl));
    const second = await call(new Request(callbackUrl));

    expect(first.status).toBe(302);
    expect(second.status).toBe(302);
    expect(second.headers.get('location')).toBe(first.headers.get('location'));
    expect(fetchMock.mock.calls.filter(([u]) => String(u) === UPSTOX_TOKEN_URL)).toHaveLength(1);

    // The stored result is handed out once; a later replay must not yield another authorization code.
    const third = await call(new Request(callbackUrl));
    expect(third.status).toBe(400);
  });

  it('makes a second load wait for a slow first /callback instead of failing', async () => {
    let exchanges = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== UPSTOX_TOKEN_URL) throw new Error(`unexpected fetch ${url}`);
      if (exchanges++ === 0) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return new Response(JSON.stringify({ access_token: 'upstox-at', user_id: 'AB1234' }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'error', errors: [{ errorCode: 'UDAPI100057', message: 'Invalid Auth code' }] }), { status: 401 });
    }));
    const worker = await loadWorker();
    const call = (req: Request) => worker.fetch(req, env, executionContext());
    const upstoxState = await startSignIn(call);

    const callbackUrl = `${ORIGIN}/callback?code=upstox-code&state=${encodeURIComponent(upstoxState)}`;
    const [first, second] = await Promise.all([call(new Request(callbackUrl)), call(new Request(callbackUrl))]);

    expect(exchanges).toBe(1);
    expect(first.status).toBe(302);
    expect(second.status).toBe(302);
    expect(second.headers.get('location')).toBe(first.headers.get('location'));
  }, 15_000);

  it('recovers when two loads of /callback both reach Upstox and one loses the single-use code', async () => {
    let exchanges = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== UPSTOX_TOKEN_URL) throw new Error(`unexpected fetch ${url}`);
      if (exchanges++ === 0) {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return new Response(JSON.stringify({ access_token: 'upstox-at', user_id: 'AB1234' }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'error', errors: [{ errorCode: 'UDAPI100057', message: 'Invalid Auth code' }] }), { status: 401 });
    }));
    const worker = await loadWorker();
    const call = (req: Request) => worker.fetch(req, env, executionContext());
    const upstoxState = await startSignIn(call);

    // Both loads miss the result key, as they can when KV has not yet shown the other's marker.
    const realGet = env.OAUTH_KV.get.bind(env.OAUTH_KV);
    let hiddenReads = 2;
    vi.spyOn(env.OAUTH_KV, 'get').mockImplementation(async (key: string, opts?: any) => {
      if (key.startsWith('callback:') && hiddenReads > 0) { hiddenReads--; return null; }
      return realGet(key, opts);
    });

    const callbackUrl = `${ORIGIN}/callback?code=upstox-code&state=${encodeURIComponent(upstoxState)}`;
    const [first, second] = await Promise.all([call(new Request(callbackUrl)), call(new Request(callbackUrl))]);

    expect(exchanges).toBe(2);
    expect(first.status).toBe(302);
    expect(second.status).toBe(302);
    expect(second.headers.get('location')).toBe(first.headers.get('location'));
  }, 15_000);

  it('shows the Upstox reason with a 400 when the code exchange is rejected', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ status: 'error', errors: [{ errorCode: 'UDAPI100058', message: 'No segments for these users are active.' }] }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    )));
    const worker = await loadWorker();
    const call = (req: Request) => worker.fetch(req, env, executionContext());
    const state = btoa(JSON.stringify({ clientId: 'c', clientSessionId: 's', redirectUri: CLIENT_REDIRECT, scope: [] }));

    const res = await call(new Request(`${ORIGIN}/callback?code=used&state=${encodeURIComponent(state)}`));

    expect(res.status).toBe(400);
    expect(await res.text()).toContain('No segments for these users are active.');
  });

  it('rejects an unregistered redirect_uri on /authorize with 400 instead of crashing', async () => {
    mockUpstox();
    const worker = await loadWorker();
    const { clientId, call } = await connect(worker, env);

    const url = new URL(`${ORIGIN}/authorize`);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'https://claude.com/api/mcp/auth_callback',
      state: 's',
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
    }).toString();
    const res = await call(new Request(url));
    expect(res.status).toBe(400);
  });
});
