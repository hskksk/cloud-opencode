import { timingSafeEqual } from 'node:crypto';

export function verifyRuntimeBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (authorizationHeader === undefined || expectedToken.length === 0) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (match === null) {
    return false;
  }
  const provided = match[1];
  if (provided === undefined) {
    return false;
  }
  const providedBuffer = Buffer.from(provided, 'utf8');
  const expectedBuffer = Buffer.from(expectedToken, 'utf8');
  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return timingSafeEqual(providedBuffer, expectedBuffer);
}
