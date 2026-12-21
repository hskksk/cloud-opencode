import { redirect } from 'next/navigation';
import { consoleSession } from '../../src/server/auth';

export default async function Sessions() {
  if (!(await consoleSession())) redirect('/login?next=%2Fsessions');
  return null;
}
