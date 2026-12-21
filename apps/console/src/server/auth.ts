import NextAuth from 'next-auth';
import GitHub from 'next-auth/providers/github';
import { randomUUID } from 'node:crypto';
import { consoleOrigin, isAllowedGithubId, sessionMaxAge } from './access';

declare module 'next-auth' {
  interface Session {
    githubId?: string;
    csrf?: string;
    authorizedUntil?: number;
  }
}

export const { auth, handlers, signIn, signOut } = NextAuth(() => ({
  providers: [GitHub],
  useSecureCookies: consoleOrigin().startsWith('https:'),
  pages: { signIn: '/login', error: '/login' },
  session: { strategy: 'jwt', maxAge: sessionMaxAge },
  callbacks: {
    signIn({ account }) {
      return account?.provider === 'github' && isAllowedGithubId(account.providerAccountId);
    },
    jwt({ token, account }) {
      if (account?.provider === 'github') {
        token.githubId = account.providerAccountId;
        token.csrf = randomUUID();
        token.authorizedUntil = Date.now() + sessionMaxAge * 1000;
      }
      if (
        !isAllowedGithubId(token.githubId) ||
        typeof token.authorizedUntil !== 'number' ||
        token.authorizedUntil <= Date.now()
      ) {
        return null;
      }
      return token;
    },
    session({ session, token }) {
      session.githubId = typeof token.githubId === 'string' ? token.githubId : undefined;
      session.csrf = typeof token.csrf === 'string' ? token.csrf : undefined;
      session.authorizedUntil =
        typeof token.authorizedUntil === 'number' ? token.authorizedUntil : undefined;
      return session;
    },
  },
  logger: {
    error(error) {
      console.error('[console auth]', error.name);
    },
    warn(code) {
      console.warn('[console auth]', code);
    },
    debug() {},
  },
}));

export async function consoleSession() {
  const session = await auth();
  if (
    !session?.csrf ||
    !session.authorizedUntil ||
    session.authorizedUntil <= Date.now() ||
    !isAllowedGithubId(session.githubId)
  ) {
    return null;
  }
  return { csrf: session.csrf, expiresAt: session.authorizedUntil };
}
