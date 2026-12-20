import { handle } from '@hono/vercel';
import type { Hono } from 'hono';
import type { ControlPlaneContainer } from '../container.js';
import { createDefaultControlPlane } from '../default-container.js';
import { createApp, type AppEnv, type ControlPlaneRouteExtensions } from '../http/app.js';
import { createT09RouteExtensions } from '../t09/routes.js';

export type VercelHandler = (request: Request) => Response | Promise<Response>;

export function createPublicApiHandler(
  container: ControlPlaneContainer,
  extensions: ControlPlaneRouteExtensions = createT09RouteExtensions(container),
): VercelHandler {
  const app = createApp(container, extensions);
  return handle(app);
}

let cachedApp: Hono<AppEnv> | null = null;
let cachedHandler: VercelHandler | null = null;

export function getDefaultPublicApiHandler(): VercelHandler {
  if (cachedHandler !== null) return cachedHandler;
  const container = createDefaultControlPlane();
  cachedApp = createApp(container, createT09RouteExtensions(container));
  cachedHandler = handle(cachedApp);
  return cachedHandler;
}

export default function handler(request: Request): Response | Promise<Response> {
  return getDefaultPublicApiHandler()(request);
}
