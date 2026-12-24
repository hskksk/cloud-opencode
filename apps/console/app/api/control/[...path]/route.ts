import { consoleUsesMock } from '../../../../src/mock/mode';
import { consoleOrigin } from '../../../../src/server/access';
import { consoleSession } from '../../../../src/server/auth';
import { controlPlaneRelay } from '../../../../src/server/relay';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const relay = controlPlaneRelay({
  authorize: consoleSession,
  origin: consoleOrigin,
  upstream: () => ({
    baseUrl: process.env.CONSOLE_CONTROL_PLANE_URL ?? '',
    bearer: process.env.CONSOLE_CONTROL_PLANE_API_KEY ?? '',
  }),
});

async function handler(request: Request, context: { params: Promise<{ path: string[] }> }) {
  if (consoleUsesMock()) {
    return Response.json(
      { status: 503, code: 'CONSOLE_DEMO_MODE' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  return relay(request, (await context.params).path);
}

export { handler as GET, handler as POST, handler as PATCH, handler as PUT, handler as DELETE };
