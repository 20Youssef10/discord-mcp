/** Caller authentication for the HTTP transport: static tokens or OpenID Connect access tokens. */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { OAuthError } from '@modelcontextprotocol/server';
import type { Principal } from '@discord-mcp/contracts';

/** What a verifier learned about the bearer token. `token` is a digest, never the raw secret. */
export interface AuthResult {
  readonly principal: Principal;
  /** SHA-256 digest of the presented token, safe to log or expose as `AuthInfo.token`. */
  readonly token: string;
  readonly clientId: string;
  readonly expiresAt?: number;
}

export interface TokenVerifier {
  verifyAccessToken(token: string): Promise<AuthResult>;
}

export interface StaticToken {
  readonly token: string;
  readonly principal: string;
  readonly scopes: readonly string[];
  readonly expiresAt?: string;
}

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(digest(left));
  const b = Buffer.from(digest(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Fixed tokens from the operator's configuration file; compared in constant time. */
export class StaticTokenVerifier implements TokenVerifier {
  private readonly tokens: readonly StaticToken[];

  constructor(tokens: readonly StaticToken[]) {
    this.tokens = tokens;
  }

  async verifyAccessToken(token: string): Promise<AuthResult> {
    const match = this.tokens.find((entry) => safeEqual(entry.token, token));
    if (!match) throw new OAuthError('invalid_token', 'Unknown token.');
    if (match.expiresAt && Date.parse(match.expiresAt) <= Date.now()) {
      throw new OAuthError('invalid_token', 'Token has expired.');
    }
    return {
      principal: {
        id: `static:${match.principal}`,
        kind: 'static',
        scopes: [...match.scopes],
        displayName: match.principal,
      },
      token: digest(token),
      clientId: match.principal,
      // The SDK auth middleware rejects tokens without an expiration; a token with no
      // configured expiry is treated as valid until revoked (2100-01-01).
      expiresAt: match.expiresAt ? Math.floor(Date.parse(match.expiresAt) / 1000) : 4_102_444_800,
    };
  }
}

export interface OidcOptions {
  readonly issuer: string;
  readonly jwksUri?: string;
  readonly audience?: string;
  /** Allow an http (non-TLS) issuer; only acceptable for loopback development issuers. */
  readonly insecureIssuer?: boolean;
}

/**
 * Verifies JWT access tokens issued by an OpenID Connect provider. Scopes come from the
 * `scope` claim (space separated) or a `scopes` array claim; `sub` and `exp` are required.
 */
export async function oidcTokenVerifier(
  options: OidcOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<TokenVerifier> {
  const issuer = options.issuer.replace(/\/+$/, '');
  let issuerUrl: URL;
  try {
    issuerUrl = new URL(issuer);
  } catch {
    throw new Error(`OIDC issuer is not a valid URL: ${issuer}`);
  }
  if (issuerUrl.protocol !== 'https:' && !options.insecureIssuer) {
    throw new Error(
      'Refusing a non-https OIDC issuer; set insecureIssuer only for loopback development.',
    );
  }
  let jwksUri: string | undefined = options.jwksUri;
  let fromDiscovery = false;
  if (jwksUri === undefined) {
    const response = await fetchImpl(`${issuer}/.well-known/openid-configuration`, {
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      let metadata: { jwks_uri?: unknown };
      try {
        metadata = (await response.json()) as { jwks_uri?: unknown };
      } catch {
        throw new Error('OIDC discovery returned invalid JSON.');
      }
      if (metadata.jwks_uri !== undefined) {
        if (typeof metadata.jwks_uri !== 'string') {
          throw new Error('OIDC discovery returned a non-string jwks_uri.');
        }
        jwksUri = metadata.jwks_uri;
        fromDiscovery = true;
      }
    }
  }
  jwksUri ??= `${issuer}/.well-known/jwks.json`;

  // The JWKS endpoint is a trust decision: a discovery document must not be able to point us at
  // an arbitrary origin (which would let that origin mint tokens we accept).
  let parsedJwksUrl: URL;
  try {
    parsedJwksUrl = new URL(jwksUri);
  } catch {
    throw new Error(`OIDC jwks_uri is not a valid URL: ${jwksUri}`);
  }
  if (!options.insecureIssuer && parsedJwksUrl.protocol !== 'https:') {
    throw new Error(
      `Refusing a non-https jwks_uri (jwks_uri protocol ${parsedJwksUrl.protocol}); set insecureIssuer only for loopback development.`,
    );
  }
  if (fromDiscovery && !options.insecureIssuer) {
    if (parsedJwksUrl.origin !== issuerUrl.origin) {
      throw new Error(
        `OIDC discovery jwks_uri origin (${parsedJwksUrl.origin}) does not match issuer origin (${issuerUrl.origin}).`,
      );
    }
  }

  // jose v6 uses the exported `customFetch` symbol (not a `fetch` option) for JWKS retrieval,
  // so the same injected implementation is used for discovery and for key refresh.
  const jwks = createRemoteJWKSet(parsedJwksUrl, {
    [customFetch]: (url, init) => fetchImpl(url, init),
  });
  return {
    async verifyAccessToken(token: string) {
      let claims: Record<string, unknown>;
      try {
        const result = await jwtVerify(token, jwks, {
          issuer,
          ...(options.audience ? { audience: options.audience } : {}),
        });
        claims = result.payload as Record<string, unknown>;
      } catch (error) {
        throw new OAuthError(
          'invalid_token',
          `Token rejected: ${error instanceof Error ? error.message : 'verification failed'}`,
        );
      }
      const sub = typeof claims.sub === 'string' ? claims.sub : '';
      if (!sub) throw new OAuthError('invalid_token', 'Token has no sub claim.');
      if (typeof claims.exp !== 'number')
        throw new OAuthError('invalid_token', 'Token has no exp claim.');
      const scopeClaim = claims.scope;
      const scopesClaim = claims.scopes;
      const scopes = Array.isArray(scopesClaim)
        ? scopesClaim.filter((item): item is string => typeof item === 'string')
        : typeof scopeClaim === 'string'
          ? scopeClaim.split(/\s+/).filter(Boolean)
          : [];
      const clientId = typeof claims.client_id === 'string' ? claims.client_id : 'oidc';
      return {
        principal: { id: `oidc:${sub}`, kind: 'oidc', scopes, displayName: sub },
        token: digest(token),
        clientId,
        expiresAt: claims.exp,
      };
    },
  };
}
