import { notFound, redirect } from 'next/navigation';
import { SessionIdSchema } from '@cloud-opencode/contracts/id-schemas';
import { consoleSession } from '../../../src/server/auth';
import { sessionReturnPath } from '../../../src/server/access';

export default async function SessionPage({
  params,
  searchParams,
}: {
  params: Promise<{ sessionId: string }>;
  searchParams: Promise<{ turn?: string }>;
}) {
  const { sessionId } = await params;
  if (!SessionIdSchema.safeParse(sessionId).success) notFound();
  const { turn } = await searchParams;
  const path = sessionReturnPath(
    `/sessions/${sessionId}${typeof turn === 'string' ? `?turn=${turn}` : ''}`,
  );
  if (!(await consoleSession())) redirect(`/login?next=${encodeURIComponent(path)}`);
  return null;
}
