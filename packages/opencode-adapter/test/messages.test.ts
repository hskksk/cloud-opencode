import { describe, expect, it } from 'vitest';
import {
  OpenCodeAdapterError,
  canonicalizeOpenCodeMessage,
  canonicalizeOpenCodeMessages,
} from '../src/index.js';
import { loadJsonFixture } from './helpers.js';

interface MessageFixture {
  readonly sessionId: string;
  readonly messages: readonly unknown[];
}

const fixture = loadJsonFixture<MessageFixture>(
  new URL('../fixtures/v2-messages.json', import.meta.url),
);

describe('OpenCode V2 canonical messages', () => {
  it('converts V2 user and assistant messages and drops other message types', () => {
    const messages = canonicalizeOpenCodeMessages(fixture.messages);
    expect(messages.map((message) => message.id)).toEqual([
      'msg_fixture_user_1',
      'msg_fixture_assistant_1',
      'msg_fixture_assistant_2',
    ]);

    const [user, assistant1, assistant2] = messages;
    expect(user).toMatchObject({
      id: 'msg_fixture_user_1',
      type: 'user',
      content: [{ type: 'text', text: 'Review the build failure' }],
      time: { created: 1766000001000 },
      metadata: { managedTurnId: 'trn_fixture_turn_1' },
      files: [
        {
          data: 'aGVsbG8=',
          mime: 'text/plain',
          source: { type: 'inline' },
          name: 'error.log',
        },
      ],
      agents: [{ name: 'build' }],
      skills: [{ id: 'skill_fixture' }],
    });
    expect(user).not.toHaveProperty('text');
    expect(user).not.toHaveProperty('role');
    expect(user).not.toHaveProperty('parts');

    expect(assistant1).toMatchObject({
      id: 'msg_fixture_assistant_1',
      type: 'assistant',
      agent: 'build',
      model: { providerID: 'opencode-go', id: 'glm-5' },
      finish: 'stop',
      cost: 0.0123,
      tokens: { input: 100, output: 20 },
      metadata: { trace: 'fixture-1' },
      time: {
        created: 1766000002000,
        firstToken: 1766000002100,
        streamed: 1766000002500,
        completed: 1766000003000,
      },
    });
    expect(assistant1?.content.map((item) => item.type)).toEqual(['reasoning', 'tool', 'text']);
    expect(assistant1?.content[2]).toEqual({ type: 'text', text: 'The build is fixed.' });

    expect(assistant2).toMatchObject({
      id: 'msg_fixture_assistant_2',
      type: 'assistant',
      finish: 'error',
      error: { type: 'ProviderError', message: 'upstream failed' },
      model: { providerID: 'opencode-go', id: 'glm-5', variant: 'high' },
      content: [{ type: 'text', text: 'Follow-up answer.' }],
    });
  });

  it('returns null for non-conversational V2 message types', () => {
    expect(
      canonicalizeOpenCodeMessage({
        id: 'msg_switch',
        type: 'model-switched',
        time: { created: 1 },
      }),
    ).toBeNull();
    expect(
      canonicalizeOpenCodeMessage({
        id: 'msg_idle',
        type: 'idle',
        time: { created: 1 },
        outcome: 'succeeded',
      }),
    ).toBeNull();
  });

  it('rejects malformed user, assistant and V1-only messages', () => {
    expect(() =>
      canonicalizeOpenCodeMessage({ id: 'msg_missing_type', role: 'user', parts: [] }),
    ).toThrowError(OpenCodeAdapterError);
    expect(() =>
      canonicalizeOpenCodeMessage({
        id: 'msg_no_content',
        type: 'assistant',
        time: { created: 1 },
      }),
    ).toThrowError(OpenCodeAdapterError);
    expect(() =>
      canonicalizeOpenCodeMessage({ id: 'msg_no_text', type: 'user', time: { created: 1 } }),
    ).toThrowError(OpenCodeAdapterError);
    expect(() =>
      canonicalizeOpenCodeMessage({ type: 'user', text: 'x', time: { created: 1 } }),
    ).toThrowError(OpenCodeAdapterError);
  });
});
