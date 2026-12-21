import type { ReactNode } from 'react';
import { Workspace } from '../../src/features/sessions/workspace';
import { consoleSession, signOut } from '../../src/server/auth';

export const dynamic = 'force-dynamic';

export default async function SessionsLayout({ children }: { children: ReactNode }) {
  const session = await consoleSession();
  if (!session) return children;

  async function logout() {
    'use server';
    await signOut({ redirectTo: '/login' });
  }

  return (
    <Workspace csrf={session.csrf} logout={logout}>
      {children}
    </Workspace>
  );
}
