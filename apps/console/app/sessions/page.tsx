import { redirect } from 'next/navigation';
import { consoleSession, signOut } from '../../src/server/auth';

export const dynamic = 'force-dynamic';

export default async function Sessions() {
  if (!(await consoleSession())) redirect('/login?next=%2Fsessions');

  async function logout() {
    'use server';
    await signOut({ redirectTo: '/login' });
  }

  return (
    <main className="login-page">
      <section className="login-card">
        <h1>Cloud OpenCode</h1>
        <p>ログイン済み</p>
        <form action={logout}>
          <button className="button" type="submit">
            ログアウト
          </button>
        </form>
      </section>
    </main>
  );
}
