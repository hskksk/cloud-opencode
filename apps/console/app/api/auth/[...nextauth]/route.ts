import { consoleUsesMock } from '../../../../src/mock/mode';
import { handlers } from '../../../../src/server/auth';

function handler(request: Parameters<typeof handlers.GET>[0]) {
  if (consoleUsesMock()) return new Response(null, { status: 404 });
  return request.method === 'POST' ? handlers.POST(request) : handlers.GET(request);
}

export { handler as GET, handler as POST };
