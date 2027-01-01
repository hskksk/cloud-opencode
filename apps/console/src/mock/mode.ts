export const FORCE_CONSOLE_MOCK = true;

export function consoleUsesMock(mode = process.env.CONSOLE_MODE) {
  if (!mode) return FORCE_CONSOLE_MOCK;
  if (mode === 'demo') return true;
  if (mode === 'live') return false;
  throw new Error('CONSOLE_MODE must be demo or live');
}
