import { GET as dispatchGet, POST as dispatchPost } from '../../src/functions/outbox-dispatcher.js';

export const GET = dispatchGet;
export const POST = dispatchPost;
