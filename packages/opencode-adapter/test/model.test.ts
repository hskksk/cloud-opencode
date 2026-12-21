import { describe, expect, it } from 'vitest';
import { OpenCodeAdapterError, formatModelRef, parseModelRef, sameModelRef } from '../src/index.js';

describe('OpenCode Model.Ref parsing', () => {
  it('parses public provider/model notation', () => {
    expect(parseModelRef('opencode-go/glm-5')).toEqual({
      providerID: 'opencode-go',
      id: 'glm-5',
    });
    expect(formatModelRef(parseModelRef('opencode-go/glm-5'))).toBe('opencode-go/glm-5');
  });

  it('keeps an explicit variant', () => {
    const model = parseModelRef({ providerID: 'opencode-go', id: 'glm-5', variant: 'high' });
    expect(model).toEqual({ providerID: 'opencode-go', id: 'glm-5', variant: 'high' });
    expect(sameModelRef(model, { providerID: 'opencode-go', id: 'glm-5' })).toBe(true);
    expect(
      sameModelRef(
        model,
        { providerID: 'opencode-go', id: 'glm-5', variant: 'low' },
        { matchVariant: true },
      ),
    ).toBe(false);
  });

  it('rejects malformed model references', () => {
    for (const value of ['glm-5', '/glm-5', 'opencode-go/', 'a/b/c', ' ']) {
      expect(() => parseModelRef(value)).toThrowError(OpenCodeAdapterError);
    }
    expect(() => parseModelRef({ providerID: 'opencode-go', id: '' })).toThrowError(
      OpenCodeAdapterError,
    );
  });
});
