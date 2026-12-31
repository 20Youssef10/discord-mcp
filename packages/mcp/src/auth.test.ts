import { describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { oidcTokenVerifier, StaticTokenVerifier } from './auth.ts';

const ISSUER = 'https://issuer.example.com';
const JWK_URI = `${ISSUER}/.well-known/jwks.json`;
const DISCOVERY_URI = `${ISSUER}/.well-known/openid-configuration`;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

async function keyMaterial(): Promise<{ privateKey: SigningKey; jwks: unknown }> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  return {
    privateKey,
    jwks: { keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] },
  };
}

async function signedToken(privateKey: SigningKey, issuer = ISSUER): Promise<string> {
  return new SignJWT({ sub: 'alice', scope: 'mcp:read mcp:tools' })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setExpirationTime('2h')
    .sign(privateKey);
}

describe('oidcTokenVerifier', () => {
  it('uses the injected fetch for both discovery and JWKS retrieval', async () => {
    const { privateKey, jwks } = await keyMaterial();
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === DISCOVERY_URI) return json({ issuer: ISSUER, jwks_uri: JWK_URI });
      if (url === JWK_URI) return json(jwks);
      return json({ error: 'not found' }, 404);
    };

    const verifier = await oidcTokenVerifier({ issuer: ISSUER }, fetchImpl);
    const result = await verifier.verifyAccessToken(await signedToken(privateKey));

    expect(result.principal).toEqual({
      id: 'oidc:alice',
      kind: 'oidc',
      scopes: ['mcp:read', 'mcp:tools'],
      displayName: 'alice',
    });
    expect(result.token).toMatch(/^[a-f0-9]{64}$/);
    expect(result.expiresAt).toBeTypeOf('number');
    expect(calls).toEqual([DISCOVERY_URI, JWK_URI]);
  });

  it('rejects a cross-origin jwks_uri obtained from discovery', async () => {
    const fetchImpl: typeof fetch = async () =>
      json({ issuer: ISSUER, jwks_uri: 'https://evil.example/jwks.json' });

    await expect(oidcTokenVerifier({ issuer: ISSUER }, fetchImpl)).rejects.toThrow(/jwks_uri/);
  });

  it('rejects an http jwks_uri without insecureIssuer, and accepts loopback http with it', async () => {
    const { privateKey, jwks } = await keyMaterial();
    const loopbackIssuer = 'http://127.0.0.1:40123';
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      seen.push(url);
      if (url === `${loopbackIssuer}/.well-known/openid-configuration`) {
        return json({ issuer: loopbackIssuer, jwks_uri: `${loopbackIssuer}/jwks.json` });
      }
      if (url === `${loopbackIssuer}/jwks.json`) return json(jwks);
      // A same-origin http jwks_uri from a non-loopback issuer must be refused above.
      return json({ issuer: ISSUER, jwks_uri: `http://${new URL(ISSUER).host}/jwks.json` });
    };

    await expect(oidcTokenVerifier({ issuer: ISSUER }, fetchImpl)).rejects.toThrow(/jwks_uri/);

    const verifier = await oidcTokenVerifier(
      { issuer: loopbackIssuer, insecureIssuer: true },
      fetchImpl,
    );
    const result = await verifier.verifyAccessToken(await signedToken(privateKey, loopbackIssuer));
    expect(result.principal.id).toBe('oidc:alice');
    expect(seen).toContain(`${loopbackIssuer}/jwks.json`);
  });

  it('rejects a non-string jwks_uri in discovery metadata', async () => {
    const fetchImpl: typeof fetch = async () => json({ issuer: ISSUER, jwks_uri: 42 });
    await expect(oidcTokenVerifier({ issuer: ISSUER }, fetchImpl)).rejects.toThrow(
      /non-string jwks_uri/,
    );
  });

  it('rejects a malformed jwks_uri with a clear error', async () => {
    const fetchImpl: typeof fetch = async () => json({ issuer: ISSUER, jwks_uri: 'not a url' });
    await expect(oidcTokenVerifier({ issuer: ISSUER }, fetchImpl)).rejects.toThrow(/jwks_uri/);
  });

  it('rejects a non-https issuer regardless of URL casing', async () => {
    const fetchImpl: typeof fetch = async () => json({});
    await expect(
      oidcTokenVerifier({ issuer: 'HTTP://issuer.example.com' }, fetchImpl),
    ).rejects.toThrow(/non-https/);
  });

  it('uses a timeout and redirect: error for discovery and rejects invalid JSON', async () => {
    let seenInit: RequestInit | undefined;
    const fetchImpl: typeof fetch = async (_input, init) => {
      seenInit = init;
      return new Response('not json', { status: 200 });
    };
    await expect(oidcTokenVerifier({ issuer: ISSUER }, fetchImpl)).rejects.toThrow(/invalid JSON/);
    expect(seenInit?.redirect).toBe('error');
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('StaticTokenVerifier', () => {
  const verifier = new StaticTokenVerifier([
    { token: 'good', principal: 'tester', scopes: ['mcp:read'], expiresAt: '2099-01-01T00:00:00Z' },
    { token: 'expired', principal: 'old', scopes: [], expiresAt: '2000-01-01T00:00:00Z' },
    { token: 'never-expires', principal: 'permanent', scopes: [] },
  ]);

  it('maps a valid token to a static principal and a digest', async () => {
    const result = await verifier.verifyAccessToken('good');
    expect(result.principal).toEqual({
      id: 'static:tester',
      kind: 'static',
      scopes: ['mcp:read'],
      displayName: 'tester',
    });
    expect(result.token).toMatch(/^[a-f0-9]{64}$/);
  });

  it('gives a token without an expiry a far-future expiration', async () => {
    const result = await verifier.verifyAccessToken('never-expires');
    expect(result.expiresAt).toBeGreaterThan(Date.now() / 1000);
  });

  it('rejects unknown and expired tokens', async () => {
    await expect(verifier.verifyAccessToken('unknown')).rejects.toThrow(/Unknown token/);
    await expect(verifier.verifyAccessToken('expired')).rejects.toThrow(/expired/);
  });
});
