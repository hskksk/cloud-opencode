import { redirect } from 'next/navigation';
import { consoleUsesMock } from '../../src/mock/mode';
import { sessionReturnPath } from '../../src/server/access';
import { consoleSession, signIn } from '../../src/server/auth';

export const dynamic = 'force-dynamic';

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; error?: string }>;
}) {
  const query = await searchParams;
  const next = sessionReturnPath(query.next);
  if (consoleUsesMock()) redirect(next);
  if (!query.error && (await consoleSession())) redirect(next);

  async function login() {
    'use server';
    await signIn('github', { redirectTo: next });
  }

  return (
    <main className="login-page">
      <section className="login-card">
        <span className="brand-mark" aria-hidden="true">
          &gt;_
        </span>
        <h1>Cloud OpenCode</h1>
        <p>許可された GitHub アカウントでセッションを開きます。</p>
        {query.error && (
          <p role="alert">ログインできませんでした。許可されたアカウントで再試行してください。</p>
        )}
        <form action={login}>
          <button className="button primary" type="submit">
            GitHub で続行
          </button>
        </form>
      </section>
    </main>
  );
}
