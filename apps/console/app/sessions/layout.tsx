import type { ReactNode } from 'react';
import { Workspace } from '../../src/features/sessions/workspace';
import { consoleUsesMock } from '../../src/mock/mode';
import { consoleSession, signOut } from '../../src/server/auth';

export const dynamic = 'force-dynamic';

export default async function SessionsLayout({ children }: { children: ReactNode }) {
  if (consoleUsesMock()) {
    return (
      <Workspace csrf="" mock>
        {children}
      </Workspace>
    );
  }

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
