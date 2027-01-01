/** Streamable HTTP transport on `node:http`, with host/origin validation and bearer auth in front. */
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { toWebRequest } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  originValidationResponse,
  requireBearerAuth,
} from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import type { ApprovalStore, Clock, Logger, Principal } from '@discord-mcp/contracts';
import { DiscordMcpError, MCP_SCOPES } from '@discord-mcp/contracts';
import type { MetricsRegistry } from '@discord-mcp/observability';
import type { TokenVerifier } from './auth.ts';

export type AuthMode = 'none' | 'static' | 'oidc';

export interface AuthInfoLike {
  readonly token: string;
  readonly clientId: string;
  readonly scopes: string[];
  readonly expiresAt?: number;
  /** Present only for a verified bearer token; never set for the local operator. */
  readonly principal?: Principal;
}

export interface TokenExchange {
  verifyAccessToken(token: string): Promise<AuthInfoLike>;
}

export interface HttpAppDeps {
  readonly path: string;
  readonly allowedHosts: readonly string[];
  readonly allowedOrigins: readonly string[];
  readonly publicUrl: string;
  readonly authMode: AuthMode;
  readonly verifier?: TokenVerifier;
  readonly buildServer: (principal: Principal) => McpServer;
  readonly localPrincipal: Principal;
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
  readonly serviceName: string;
  readonly oidcIssuer?: string;
  /** Queue-mode approval administration; when absent the /admin routes return 404. */
  readonly approvals?: ApprovalStore;
  readonly clock?: Clock;
}

export interface HttpApp {
  readonly path: string;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly close: () => Promise<void>;
}

/** 401 challenge for requests that cannot be authenticated, with the required WWW-Authenticate header. */
export function unauthenticatedResponse(message = 'Authentication is required.'): Response {
  return Response.json(
    { error: { code: 'UNAUTHENTICATED', message } },
    { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } },
  );
}

/**
 * Authenticate a request or return a 401 challenge. In `none` mode this yields local auth info;
 * in authenticated modes it verifies the bearer token and never falls back to the local operator.
 */
export async function authenticateOr401(
  request: Request,
  authMode: AuthMode,
  exchange: TokenExchange | undefined,
  localPrincipal: Principal,
): Promise<AuthInfoLike | Response> {
  if (authMode === 'none') {
    return {
      token: 'local',
      clientId: localPrincipal.id,
      scopes: [...localPrincipal.scopes],
    };
  }
  if (!exchange) return unauthenticatedResponse('Authentication is not configured.');
  const outcome = await requireBearerAuth({ verifier: exchange })(request);
  return outcome instanceof Response ? outcome : (outcome as AuthInfoLike);
}

export function createHttpApp(deps: HttpAppDeps): HttpApp {
  // Misconfiguration must fail at startup, not surface as a 500 (or, worse, as the local
  // operator) on every request once the server is already accepting traffic.
  if (deps.authMode !== 'none' && !deps.verifier) {
    throw new DiscordMcpError(
      'CONFIG_INVALID',
      `authMode '${deps.authMode}' requires a token verifier.`,
    );
  }
  const configured = deps.verifier;
  // The SDK passes the auth info we return straight through to the server factory, so the
  // verified principal rides along on the auth info itself. No digest-to-principal map is kept:
  // it could grow without bound and could be made to fall back to the local operator identity.
  const exchange: TokenExchange | undefined = configured
    ? {
        async verifyAccessToken(token: string): Promise<AuthInfoLike> {
          const result = await configured.verifyAccessToken(token);
          return {
            token: result.token,
            clientId: result.clientId,
            scopes: [...result.principal.scopes],
            ...(result.expiresAt === undefined ? {} : { expiresAt: result.expiresAt }),
            principal: result.principal,
          };
        },
      }
    : undefined;

  const principalFor = (authInfo: AuthInfoLike | undefined): Principal => {
    if (!authInfo || deps.authMode === 'none') return deps.localPrincipal;
    if (!authInfo.principal) {
      throw new DiscordMcpError(
        'UNAUTHENTICATED',
        'Authenticated principal is unknown to this process',
      );
    }
    return authInfo.principal;
  };

  const handler = createMcpHandler(
    (ctx: { authInfo?: AuthInfoLike }) => deps.buildServer(principalFor(ctx.authInfo)),
    { legacy: 'stateless' },
  );

  const authenticate = (request: Request): Promise<AuthInfoLike | Response> =>
    authenticateOr401(request, deps.authMode, exchange, deps.localPrincipal);

  const fetchApp = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const hostProblem = hostHeaderValidationResponse(request, [...deps.allowedHosts]);
    if (hostProblem) return hostProblem;

    if (url.pathname === '/healthz') {
      return Response.json({ ok: true, service: deps.serviceName, time: new Date().toISOString() });
    }
    if (url.pathname === '/metrics') {
      if (deps.authMode !== 'none') {
        const auth = await authenticate(request);
        if (auth instanceof Response) return auth;
        if (!auth.principal) {
          return unauthenticatedResponse('Authenticated principal is unknown to this process.');
        }
      }
      return new Response(deps.metrics.render(), {
        headers: { 'content-type': 'text/plain; version=0.0.4' },
      });
    }
    if (url.pathname === '/admin/approvals' || url.pathname.startsWith('/admin/approvals/')) {
      if (!deps.approvals) {
        return Response.json({ error: { code: -32601, message: 'Not found' } }, { status: 404 });
      }
      const originProblem = originValidationResponse(request, [...deps.allowedOrigins]);
      if (originProblem) return originProblem;
      const auth = await authenticate(request);
      if (auth instanceof Response) return auth;
      const scopes = auth.scopes ?? [];
      const allowed =
        scopes.includes('*') ||
        scopes.includes('discord.automation.write') ||
        scopes.includes('discord.audit.read');
      if (!allowed) {
        return Response.json(
          {
            error: {
              code: 'FORBIDDEN',
              message: 'Approval administration requires an operator scope.',
            },
          },
          { status: 403 },
        );
      }
      const clock = deps.clock ?? { now: () => new Date(), nowIso: () => new Date().toISOString() };
      if (url.pathname === '/admin/approvals') {
        if (request.method !== 'GET') {
          return Response.json({ error: { code: 'METHOD_NOT_ALLOWED' } }, { status: 405 });
        }
        const status = url.searchParams.get('status') ?? undefined;
        const validStatuses = ['pending', 'approved', 'rejected', 'expired', 'consumed'];
        if (status && !validStatuses.includes(status)) {
          return Response.json({ error: { code: 'VALIDATION_FAILED' } }, { status: 400 });
        }
        const approvals = await deps.approvals.list(
          status as 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed' | undefined,
        );
        return Response.json({ approvals, count: approvals.length });
      }
      const match = /^\/admin\/approvals\/([^/]+)\/(approve|reject)$/.exec(url.pathname);
      if (!match || request.method !== 'POST') {
        return Response.json({ error: { code: -32601, message: 'Not found' } }, { status: 404 });
      }
      const approvalId = decodeURIComponent(match[1] ?? '');
      const existing = await deps.approvals.get(approvalId);
      if (!existing) {
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      }
      const changed = await deps.approvals.setStatus(
        approvalId,
        match[2] === 'approve' ? 'approved' : 'rejected',
      );
      if (!changed) {
        return Response.json({ error: { code: 'CONFLICT' } }, { status: 409 });
      }
      return Response.json({
        approval: { ...existing, status: match[2] === 'approve' ? 'approved' : 'rejected' },
        decided_at: clock.nowIso(),
      });
    }
    const wellKnown = [
      '/.well-known/oauth-protected-resource',
      `/.well-known/oauth-protected-resource${deps.path}`,
    ];
    if (wellKnown.includes(url.pathname)) {
      return Response.json({
        resource: deps.publicUrl,
        ...(deps.oidcIssuer ? { authorization_servers: [deps.oidcIssuer] } : {}),
        scopes_supported: [...MCP_SCOPES],
        bearer_methods_supported: ['header'],
      });
    }
    if (url.pathname !== deps.path) {
      return Response.json({ error: { code: -32601, message: 'Not found' } }, { status: 404 });
    }
    const originProblem = originValidationResponse(request, [...deps.allowedOrigins]);
    if (originProblem) return originProblem;

    const auth = await authenticate(request);
    if (auth instanceof Response) {
      deps.metrics.inc('http_requests_total', { outcome: 'unauthorized' });
      return auth;
    }
    // A verified token always carries its principal. If it is missing, refuse with 401 here in
    // the fetch wrapper rather than letting the factory throw and turn into a 500.
    if (deps.authMode !== 'none' && !auth.principal) {
      deps.metrics.inc('http_requests_total', { outcome: 'unauthorized' });
      return unauthenticatedResponse('Authenticated principal is unknown to this process.');
    }
    try {
      const response = await handler.fetch(request, { authInfo: auth });
      deps.metrics.inc('http_requests_total', {
        outcome: response.ok ? 'ok' : `http_${response.status}`,
      });
      return response;
    } catch (error) {
      deps.logger.error('mcp http handler failed', { error });
      return Response.json({ error: { code: -32603, message: 'Internal error' } }, { status: 500 });
    }
  };

  return {
    path: deps.path,
    fetch: fetchApp,
    close: async () => {
      await handler.close();
    },
  };
}

/** Bridges `node:http` to the fetch-style app and writes the response back. */
export function createNodeServer(
  app: HttpApp,
  deps: {
    readonly logger: Logger;
    readonly requestTimeoutMs: number;
    readonly maxBodyBytes: number;
  },
): http.Server {
  return http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const request = await toWebRequest(req, undefined, {
          signal: AbortSignal.timeout(deps.requestTimeoutMs),
          maxRequestBodySize: deps.maxBodyBytes,
        });
        const response = await app.fetch(request);
        await sendWebResponse(res, response);
      } catch (error) {
        deps.logger.warn('http request failed', { error });
        if (res.headersSent) {
          res.destroy();
          return;
        }
        const mapped = requestError(error);
        res.writeHead(mapped.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: mapped.code, message: mapped.message } }));
      }
    })();
  });
}

function requestError(error: unknown): { status: number; code: number; message: string } {
  if (error && typeof error === 'object') {
    const candidate = error as { status?: unknown; name?: unknown };
    if (candidate.status === 413 || candidate.name === 'RequestBodyTooLargeError') {
      return { status: 413, code: -32600, message: 'Request body is too large' };
    }
    if (candidate.name === 'TimeoutError' || candidate.name === 'AbortError') {
      return { status: 408, code: -32600, message: 'Request timed out' };
    }
  }
  return { status: 500, code: -32603, message: 'Internal error' };
}

export async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  const cookies =
    (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === 'content-encoding' ||
      lower === 'transfer-encoding' ||
      lower === 'content-length' ||
      lower === 'set-cookie'
    ) {
      return;
    }
    headers[key] = value;
  });
  if (cookies.length > 0) headers['set-cookie'] = cookies;
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
  try {
    await pipeline(stream, res);
  } catch {
    res.destroy();
  }
}
