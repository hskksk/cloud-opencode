import { expect, it, vi } from 'vitest';
import { requestMock } from '../src/mock/api';
import { completeTurn, initialDemoData, mockSession, mockTurn } from '../src/mock/data';

it('reports availability for saved, ongoing and missing demo history', async () => {
  const state = initialDemoData();
  const saved = state.sessions[0]!;
  const missing = mockSession({}, 'NOSTORED');
  const active = mockSession({}, 'DEMOACTIVE');
  state.sessions.push(missing, active);
  state.turns.push(
    { turn: mockTurn(active, 'ongoing'), reply: '', completeAt: Number.MAX_SAFE_INTEGER },
    {
      turn: completeTurn(mockTurn(saved, 'missing')),
      reply: '',
      completeAt: 0,
      archiveMissing: true,
    },
    {
      turn: completeTurn(mockTurn(missing, 'missing')),
      reply: '',
      completeAt: 0,
      archiveMissing: true,
    },
  );
  vi.stubGlobal('sessionStorage', {
    getItem: () => JSON.stringify(state),
  });
  try {
    const history = async (id: string) =>
      requestMock(`sessions/${id}/messages?runtime=never`).json();
    expect(await history(active.id)).toMatchObject({ availability: 'complete', items: [] });
    expect(await history(saved.id)).toMatchObject({ availability: 'partial' });
    expect(await history(missing.id)).toMatchObject({ availability: 'unavailable', items: [] });
    expect(await history(state.sessions[1]!.id)).toMatchObject({
      availability: 'complete',
      items: [],
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
