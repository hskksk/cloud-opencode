import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OPENCODE_DEFAULT_DIRECTORY,
  OpenCodeAdapterError,
  OpenCodeV2Adapter,
  buildOpenCodeBasicAuthHeader,
} from '../src/index.js';
import { MockOpenCodeServer } from './mock-opencode-server.js';
import { loadJsonFixture } from './helpers.js';

interface MessageFixture {
  readonly sessionId: string;
  readonly messages: readonly unknown[];
}

const messageFixture = loadJsonFixture<MessageFixture>(
  new URL('../fixtures/v2-messages.json', import.meta.url),
);

function isOpenCodeError(value: unknown, code: string): value is OpenCodeAdapterError {
  return value instanceof OpenCodeAdapterError && value.code === code;
}

describe('OpenCodeV2Adapter contract', () => {
  let server: MockOpenCodeServer;
  let adapter: OpenCodeV2Adapter;

  beforeEach(async () => {
    server = new MockOpenCodeServer({ password: 'integration-secret' });
    await server.start();
    adapter = new OpenCodeV2Adapter({
      baseUrl: server.baseUrl,
      password: server.password,
      allowedAgents: ['build', 'plan'],
      allowedModels: ['opencode-go/glm-5'],
    });
  });

  afterEach(async () => {
    await server.close();
  });

  it('sends Basic auth and verifies the pinned server version', async () => {
    const info = await adapter.getServerInfo();
    expect(info.version).toBe('2.6.4');
    const request = server.requests.find((item) => item.path === '/api/info');
    expect(request?.headers.authorization).toBe(buildOpenCodeBasicAuthHeader(server.password));

    const wrongPassword = new OpenCodeV2Adapter({
      baseUrl: server.baseUrl,
      password: 'wrong-password',
    });
    await expect(wrongPassword.getServerInfo()).rejects.toSatisfy((error: unknown) =>
      isOpenCodeError(error, 'OPENCODE_UNAUTHORIZED'),
    );

    const wrongVersion = new OpenCodeV2Adapter({
      baseUrl: server.baseUrl,
      password: server.password,
      expectedServerVersion: '9.9.9',
    });
    await expect(wrongVersion.getServerInfo()).rejects.toSatisfy((error: unknown) =>
      isOpenCodeError(error, 'OPENCODE_VERSION_MISMATCH'),
    );
  });

  it('creates with the CP-issued ID idempotently and validates session location on reopen', async () => {
    const input = {
      id: 'ses_fixture_created',
      title: 'Fixture Session',
      agent: 'build',
      model: 'opencode-go/glm-5' as const,
      permissions: [{ action: '*', resource: '*', effect: 'allow' as const }],
    };

    const first = await adapter.ensureSession(input);
    expect(first.created).toBe(true);
    expect(first.session).toMatchObject({
      id: 'ses_fixture_created',
      projectID: 'prj_mock_project',
      agent: 'build',
      model: { providerID: 'opencode-go', id: 'glm-5' },
      location: { directory: OPENCODE_DEFAULT_DIRECTORY },
    });
    expect(server.sessions.size).toBe(1);

    const createRequest = server.requests.find(
      (item) => item.method === 'POST' && item.path === '/api/session',
    );
    expect(createRequest?.body).toMatchObject({
      id: 'ses_fixture_created',
      title: 'Fixture Session',
      agent: 'build',
      model: { providerID: 'opencode-go', id: 'glm-5' },
      location: { directory: '/vol/workspace' },
      permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    });

    const postCountBefore = server.requests.filter(
      (item) => item.method === 'POST' && item.path === '/api/session',
    ).length;
    const second = await adapter.ensureSession(input);
    expect(second.created).toBe(false);
    expect(second.session.id).toBe('ses_fixture_created');
    const postCountAfter = server.requests.filter(
      (item) => item.method === 'POST' && item.path === '/api/session',
    ).length;
    expect(postCountAfter).toBe(postCountBefore);

    const replay = await adapter.createSession(input);
    expect(replay.id).toBe('ses_fixture_created');
    expect(server.sessions.size).toBe(1);

    server.sessions.set('ses_wrong_location', {
      id: 'ses_wrong_location',
      projectID: 'prj_mock_project',
      location: { directory: '/somewhere/else' },
      time: { created: 1, updated: 1 },
      cost: 0,
      tokens: {},
    });
    await expect(adapter.verifySession({ sessionId: 'ses_wrong_location' })).rejects.toSatisfy(
      (error: unknown) => isOpenCodeError(error, 'OPENCODE_SESSION_MISMATCH'),
    );
    await expect(
      adapter.verifySession({
        sessionId: 'ses_fixture_created',
        projectId: 'prj_other',
      }),
    ).rejects.toSatisfy((error: unknown) => isOpenCodeError(error, 'OPENCODE_SESSION_MISMATCH'));
  });

  it('enforces agent and model allowlists before sending session commands', async () => {
    const requestsBefore = server.requests.length;
    await expect(
      adapter.createSession({ id: 'ses_bad_agent', agent: 'forbidden' }),
    ).rejects.toSatisfy((error: unknown) => isOpenCodeError(error, 'OPENCODE_AGENT_NOT_ALLOWED'));
    await expect(
      adapter.createSession({
        id: 'ses_bad_model',
        agent: 'build',
        model: 'opencode-go/not-allowed',
      }),
    ).rejects.toSatisfy((error: unknown) => isOpenCodeError(error, 'OPENCODE_MODEL_NOT_ALLOWED'));
    expect(server.requests.length).toBe(requestsBefore);

    await adapter.ensureSession({
      id: 'ses_controls',
      title: 'Controls',
      agent: 'build',
      model: 'opencode-go/glm-5',
    });
    await adapter.switchAgent({ sessionId: 'ses_controls', agent: 'plan' });
    await adapter.switchModel({
      sessionId: 'ses_controls',
      model: { providerID: 'opencode-go', id: 'glm-5', variant: 'high' },
    });

    expect(
      server.requests.find(
        (item) => item.method === 'POST' && item.path === '/api/session/ses_controls/agent',
      )?.body,
    ).toEqual({ agent: 'plan' });
    expect(
      server.requests.find(
        (item) => item.method === 'POST' && item.path === '/api/session/ses_controls/model',
      )?.body,
    ).toEqual({ model: { providerID: 'opencode-go', id: 'glm-5', variant: 'high' } });
    expect(server.sessions.get('ses_controls')?.agent).toBe('plan');
    expect(server.sessions.get('ses_controls')?.model).toEqual({
      providerID: 'opencode-go',
      id: 'glm-5',
      variant: 'high',
    });
  });

  it('checks the model catalog and rejects unavailable models', async () => {
    const models = await adapter.listModels();
    expect(models.map((item) => item.id)).toEqual(['glm-5']);
    const request = server.requests.find((item) => item.path === '/api/model');
    expect(request?.search).toContain('location%5Bdirectory%5D=%2Fvol%2Fworkspace');

    const matched = await adapter.assertModelAvailable('opencode-go/glm-5');
    expect(matched).toMatchObject({ providerID: 'opencode-go', modelID: 'glm-5' });
    const catalogAdapter = new OpenCodeV2Adapter({
      baseUrl: server.baseUrl,
      password: server.password,
      allowedModels: ['opencode-go/glm-5', 'opencode-go/missing'],
    });
    await expect(catalogAdapter.assertModelAvailable('opencode-go/missing')).rejects.toSatisfy(
      (error: unknown) => isOpenCodeError(error, 'OPENCODE_MODEL_UNAVAILABLE'),
    );
  });

  it('prompts with CP IDs, managedTurnId metadata and idempotent replay', async () => {
    await adapter.ensureSession({ id: 'ses_prompt', agent: 'build', model: 'opencode-go/glm-5' });
    const result = await adapter.prompt({
      sessionId: 'ses_prompt',
      userMessageId: 'msg_cp_user_1',
      turnId: 'trn_cp_turn_1',
      text: 'Please run the tests',
      metadata: { managedTurnId: 'trn_must_be_overridden', traceId: 'trace-1' },
      delivery: 'steer',
    });
    expect(result).toMatchObject({
      inboxId: 'msg_cp_user_1',
      userMessageId: 'msg_cp_user_1',
      sessionId: 'ses_prompt',
      turnId: 'trn_cp_turn_1',
    });
    expect(result.inboxItem.type).toBe('user');
    expect(result.inboxItem.payload).toMatchObject({
      text: 'Please run the tests',
      metadata: { managedTurnId: 'trn_cp_turn_1', traceId: 'trace-1' },
    });

    const promptRequest = server.requests.find(
      (item) => item.method === 'POST' && item.path === '/api/session/ses_prompt/prompt',
    );
    expect(promptRequest?.body).toMatchObject({
      id: 'msg_cp_user_1',
      text: 'Please run the tests',
      metadata: { managedTurnId: 'trn_cp_turn_1', traceId: 'trace-1' },
      delivery: 'steer',
    });

    const retry = await adapter.prompt({
      sessionId: 'ses_prompt',
      userMessageId: 'msg_cp_user_1',
      turnId: 'trn_cp_turn_1',
      text: 'Please run the tests',
      metadata: { traceId: 'trace-1' },
    });
    expect(retry.inboxItem).toEqual(result.inboxItem);
    expect(
      server.requests.filter(
        (item) => item.method === 'POST' && item.path === '/api/session/ses_prompt/prompt',
      ),
    ).toHaveLength(2);
  });

  it('passes interrupt responses through without treating them as terminal state', async () => {
    await adapter.ensureSession({
      id: 'ses_interrupt',
      agent: 'build',
      model: 'opencode-go/glm-5',
    });
    await expect(adapter.interrupt({ sessionId: 'ses_interrupt' })).resolves.toEqual({
      interrupted: true,
    });

    server.interruptResponse = { interrupted: false };
    await expect(adapter.interrupt({ sessionId: 'ses_interrupt', resume: true })).resolves.toEqual({
      interrupted: false,
    });
    const interruptRequest = server.requests
      .filter(
        (item) => item.method === 'POST' && item.path === '/api/session/ses_interrupt/interrupt',
      )
      .at(-1);
    expect(interruptRequest?.search).toBe('?resume=true');
  });

  it('lists and cancels inbox items for reconciliation', async () => {
    await adapter.ensureSession({ id: 'ses_inbox', agent: 'build', model: 'opencode-go/glm-5' });
    await adapter.prompt({
      sessionId: 'ses_inbox',
      userMessageId: 'msg_inbox_1',
      turnId: 'trn_inbox_1',
      text: 'queued',
    });
    const inbox = await adapter.listInbox('ses_inbox');
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ id: 'msg_inbox_1', sessionID: 'ses_inbox', type: 'user' });
    await adapter.cancelInboxItem({ sessionId: 'ses_inbox', inboxId: 'msg_inbox_1' });
    expect(await adapter.listInbox('ses_inbox')).toEqual([]);
  });

  it('lists V2 messages with cursor pagination and canonicalizes them', async () => {
    await adapter.ensureSession({ id: 'ses_messages', agent: 'build', model: 'opencode-go/glm-5' });
    server.messagesBySession.set('ses_messages', [...messageFixture.messages]);

    const first = await adapter.listMessages({
      sessionId: 'ses_messages',
      limit: 4,
      order: 'asc',
    });
    expect(first.messages.map((message) => message.id)).toEqual([
      'msg_fixture_user_1',
      'msg_fixture_assistant_1',
      'msg_fixture_assistant_2',
    ]);
    expect(first.nextCursor).toBe('offset:4');
    expect(first.previousCursor).toBeNull();
    const request = server.requests.find(
      (item) => item.method === 'GET' && item.path === '/api/session/ses_messages/message',
    );
    expect(request?.search).toBe('?limit=4&order=asc');

    const second = await adapter.listMessages({
      sessionId: 'ses_messages',
      limit: 4,
      order: 'asc',
      cursor: first.nextCursor ?? undefined,
    });
    expect(second.messages).toEqual([]);
    expect(second.nextCursor).toBeNull();
    expect(second.previousCursor).toBe('offset:0');
  });
});
