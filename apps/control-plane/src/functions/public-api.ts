import { handle } from '@hono/vercel';
import type { ControlPlaneContainer } from '../container.js';
import { createDefaultControlPlane } from '../default-container.js';
import { createApp, type ControlPlaneRouteExtensions } from '../http/app.js';
import { createT09RouteExtensions } from '../t09/routes.js';

export type VercelHandler = (request: Request) => Response | Promise<Response>;

export function createPublicApiHandler(
  container: ControlPlaneContainer,
  extensions: ControlPlaneRouteExtensions = createT09RouteExtensions(container),
): VercelHandler {
  const dispatch = handle(createApp(container, extensions));
  return (request) => {
    const url = new URL(request.url);
    // Vercel can forward the catch-all Function's /api path after a rewrite.
    if (url.pathname.startsWith('/api/v1/') || url.pathname.startsWith('/api/internal/v1/')) {
      url.pathname = url.pathname.slice('/api'.length);
      return dispatch(new Request(url, request));
    }
    return dispatch(request);
  };
}

let cachedHandler: VercelHandler | null = null;

export function getDefaultPublicApiHandler(): VercelHandler {
  cachedHandler ??= createPublicApiHandler(createDefaultControlPlane());
  return cachedHandler;
}

export default function handler(request: Request): Response | Promise<Response> {
  return getDefaultPublicApiHandler()(request);
}
