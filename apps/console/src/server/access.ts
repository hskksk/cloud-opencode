export const sessionMaxAge = 8 * 60 * 60;

export function isAllowedGithubId(id: unknown, allowlist = process.env.CONSOLE_GITHUB_USER_IDS) {
  return (
    typeof id === 'string' &&
    /^[1-9][0-9]*$/.test(id) &&
    (allowlist ?? '').split(',').some((entry) => entry.trim() === id)
  );
}

export function sessionReturnPath(value: unknown): string {
  if (typeof value !== 'string') return '/sessions';
  const match = /^\/sessions(?:\/(ses_[A-Za-z0-9]+))?(?:\?turn=(trn_[A-Za-z0-9]+))?$/.exec(value);
  if (!match || (match[2] && !match[1])) return '/sessions';
  return match[0];
}

export function consoleOrigin(): string {
  const value = process.env.AUTH_URL;
  if (!value) throw new Error('AUTH_URL is required');
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid AUTH_URL');
  }
  return url.origin;
}
