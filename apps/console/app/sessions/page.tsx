import { redirect } from 'next/navigation';
import { consoleUsesMock } from '../../src/mock/mode';
import { consoleSession } from '../../src/server/auth';

export default async function Sessions() {
  if (!consoleUsesMock() && !(await consoleSession())) redirect('/login?next=%2Fsessions');
  return null;
}
