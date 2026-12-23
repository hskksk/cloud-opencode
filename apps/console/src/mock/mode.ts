import { consoleOrigin } from '../server/access';

export const FORCE_CONSOLE_MOCK = true;

export function consoleUsesMock() {
  // The loopback-only browser fixture also exercises the real relay path.
  return (
    FORCE_CONSOLE_MOCK &&
    !(process.env.CONSOLE_E2E_USE_RELAY === '1' && consoleOrigin().startsWith('http://'))
  );
}
