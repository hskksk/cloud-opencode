import { getDefaultPublicApiHandler } from '../src/functions/public-api.js';

const handler = (request: Request): Response | Promise<Response> =>
  getDefaultPublicApiHandler()(request);

export default handler;
export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
export const PUT = handler;
export const OPTIONS = handler;
