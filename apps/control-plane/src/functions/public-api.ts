import { handle } from '@hono/vercel';
import type { ControlPlaneContainer } from '../container.js';
import { createDefaultControlPlane } from '../default-container.js';
import { createApp, type ControlPlaneRouteExtensions } from '../http/app.js';
import { createT09RouteExtensions } from '../t09/routes.js';

export type VercelHandler = (request: Request) => Response | Promise<Response>;

function headerValue(
  headers: Headers | Record<string, string | string[] | undefined>,
  name: string,
): string | null {
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name);
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const value = record[name.toLowerCase()] ?? record[name];
  if (Array.isArray(value)) return value.join(',');
  return typeof value === 'string' ? value : null;
}

function parseRequestUrl(request: Request): { url: URL; absolute: boolean } {
  try {
    return { url: new URL(request.url), absolute: true };
  } catch {
    // Vercel Functions may expose request.url as a path-only string.
    const hostHeader =
      headerValue(request.headers, 'x-forwarded-host') ?? headerValue(request.headers, 'host');
    const host = hostHeader?.split(',')[0]?.trim() || 'localhost';
    const protoHeader = headerValue(request.headers, 'x-forwarded-proto');
    const proto = protoHeader?.split(',')[0]?.trim() || 'https';
    return { url: new URL(request.url, `${proto}://${host}`), absolute: false };
  }
}

export function normalizeVercelRequest(request: Request): Request {
  const { url, absolute } = parseRequestUrl(request);
  let changed = !absolute;
  const rewritePath = url.searchParams.get('__path');
  if (rewritePath !== null) {
    if (url.pathname === '/api/handler') {
      url.pathname = rewritePath;
    }
    url.searchParams.delete('__path');
    // Vercel injects the wildcard match from `/v1/:path*` as a `path` query
    // parameter alongside the destination query.
    url.searchParams.delete('path');
    changed = true;
  } else if (url.pathname.startsWith('/api/v1/') || url.pathname.startsWith('/api/internal/v1/')) {
    // Vercel can forward the Function path directly during local/rewrite tests.
    url.pathname = url.pathname.slice('/api'.length);
    changed = true;
  }
  return changed ? new Request(url, request) : request;
}

export function createPublicApiHandler(
  container: ControlPlaneContainer,
  extensions: ControlPlaneRouteExtensions = createT09RouteExtensions(container),
): VercelHandler {
  const app = createApp(container, extensions);
  const dispatch = handle(app);
  return (request) => dispatch(normalizeVercelRequest(request));
}

let cachedHandler: VercelHandler | null = null;

export function getDefaultPublicApiHandler(): VercelHandler {
  cachedHandler ??= createPublicApiHandler(createDefaultControlPlane());
  return cachedHandler;
}

export default function handler(request: Request): Response | Promise<Response> {
  return getDefaultPublicApiHandler()(request);
}
