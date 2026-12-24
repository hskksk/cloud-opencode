import { handle } from '@hono/vercel';
import type { ControlPlaneContainer } from '../container.js';
import { createDefaultControlPlane } from '../default-container.js';
import { createApp, type ControlPlaneRouteExtensions } from '../http/app.js';
import { createT09RouteExtensions } from '../t09/routes.js';

export type VercelHandler = (request: Request) => Response | Promise<Response>;

function normalizeVercelRequest(request: Request): Request {
  const url = new URL(request.url);
  let changed = false;
  const rewritePath = url.searchParams.get('__path');
  if (rewritePath !== null && url.pathname === '/api/handler') {
    url.pathname = rewritePath;
    url.searchParams.delete('__path');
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
