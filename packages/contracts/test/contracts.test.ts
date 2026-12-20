import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import {
  AbortRequestSchema,
  CreateSessionRequestSchema,
  DomainNameSchema,
  EventBatchRequestSchema,
  EventBatchResponseSchema,
  EventIdSchema,
  HeartbeatRequestSchema,
  IdleRequestSchema,
  InternalProblemSchema,
  MessageSchema,
  MetadataSchema,
  OpencodeEventEnvelopeSchema,
  OpencodePromptRequestSchema,
  ProblemSchema,
  PromptAcceptedRequestSchema,
  PromptAcceptedResponseSchema,
  RuntimeReadyRequestSchema,
  RuntimeSchema,
  SSE_KEEP_ALIVE,
  SendMessageRequestSchema,
  SessionIdSchema,
  SseEventSchema,
  TurnIdSchema,
  TurnSchema,
  UpdateSessionRequestSchema,
  VolumeSchema,
  checkTerminalEventPlacement,
  classifyOpencodeExecutionTerminal,
  decodeListCursor,
  deriveEventId,
  encodeListCursor,
  evaluateJournalCursor,
  generateMessageId,
  generateOpencodeSessionId,
  generateOperationId,
  generateRuntimeId,
  generateSessionId,
  generateTurnId,
  generateUlid,
  generateVolumeId,
  resolveJournalCursor,
  serializeSseEvent,
  type ListCursorPayload,
} from '../src/index.js';

interface Fixtures {
  valid: Record<string, unknown>;
  sseEvents: unknown[];
  opencodeEvents: unknown[];
  internal: Record<string, Record<string, unknown>>;
}

const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/fixtures.json', import.meta.url), 'utf8'),
) as Fixtures;

describe('ID contracts', () => {
  it('generates time-sortable prefixed IDs', () => {
    const earlier = new Date('2026-12-18T00:00:00.000Z');
    const later = new Date('2026-12-18T00:00:01.000Z');
    const sessionId = generateSessionId(earlier);
    const laterSessionId = generateSessionId(later);
    expect(SessionIdSchema.parse(sessionId)).toBe(sessionId);
    expect(laterSessionId > sessionId).toBe(true);
    expect(generateTurnId(earlier)).toMatch(/^trn_[A-Za-z0-9]+$/);
    expect(generateRuntimeId(earlier)).toMatch(/^rtm_[A-Za-z0-9]+$/);
    expect(generateVolumeId(earlier)).toMatch(/^vol_[A-Za-z0-9]+$/);
    expect(generateMessageId(earlier)).toMatch(/^msg_[A-Za-z0-9]+$/);
    expect(generateOperationId(earlier)).toMatch(/^op_[A-Za-z0-9]+$/);
    expect(generateUlid(earlier)).toHaveLength(26);
    expect(generateOpencodeSessionId(earlier)).toMatch(/^ses_[A-Za-z0-9]+$/);
    expect(generateSessionId(earlier)).not.toBe(generateSessionId(earlier));
  });

  it('rejects IDs from another namespace', () => {
    expect(SessionIdSchema.safeParse('trn_01JABCDEF').success).toBe(false);
    expect(TurnIdSchema.safeParse('ses_01JABCDEF').success).toBe(false);
    expect(EventIdSchema.safeParse('oc_event_1').success).toBe(true);
  });

  it('derives deterministic CP event IDs', () => {
    const first = deriveEventId('trn_1', 'turn.started', '1');
    const second = deriveEventId('trn_1', 'turn.started', '1');
    const different = deriveEventId('trn_1', 'turn.completed', '1');
    expect(first).toBe(second);
    expect(first).not.toBe(different);
    expect(EventIdSchema.safeParse(first).success).toBe(true);
  });
});

describe('SSE serialization', () => {
  it('adds id only for journal events and omits it for stream.continue', () => {
    const parsed = fixtures.sseEvents.map((event) => SseEventSchema.parse(event));
    const accepted = parsed[0];
    if (!accepted) throw new Error('missing turn.accepted fixture');
    const acceptedWire = serializeSseEvent(accepted);
    expect(acceptedWire.startsWith('id: 0\nevent: turn.accepted\ndata: {')).toBe(true);
    expect(acceptedWire.endsWith('\n\n')).toBe(true);

    const streamContinue = parsed.find((event) => event.event === 'stream.continue');
    if (!streamContinue) throw new Error('missing stream.continue fixture');
    const wire = serializeSseEvent(streamContinue);
    expect(wire).not.toContain('id:');
    expect(wire).toContain('event: stream.continue');
    expect(wire).toContain('"afterSeq":4');
    expect(SSE_KEEP_ALIVE).toBe(': keep-alive\n\n');
  });
});

describe('OpenCode V2 contracts', () => {
  it('validates envelopes and only treats execution events as Turn terminal', () => {
    expect(OpencodeEventEnvelopeSchema.safeParse(fixtures.opencodeEvents[0]).success).toBe(true);
    expect(
      OpencodeEventEnvelopeSchema.safeParse({
        id: 'oc_1',
        created: 1,
        type: 'session.execution.succeeded',
      }).success,
    ).toBe(false);
    expect(
      OpencodeEventEnvelopeSchema.safeParse({
        id: 'oc_1',
        created: 1,
        type: 'session.execution.succeeded',
        data: {},
        properties: {},
      }).success,
    ).toBe(false);
    expect(classifyOpencodeExecutionTerminal({ type: 'session.execution.failed' })).toBe('failed');
    expect(classifyOpencodeExecutionTerminal({ type: 'session.step.failed' })).toBeNull();
    expect(classifyOpencodeExecutionTerminal({ type: 'session.tool.failed' })).toBeNull();
    expect(classifyOpencodeExecutionTerminal({ type: 'session.idle' })).toBeNull();
  });

  it('validates prompt requests', () => {
    expect(
      OpencodePromptRequestSchema.safeParse({
        id: 'msg_1',
        text: 'hi',
        metadata: { managedTurnId: 'trn_1' },
      }).success,
    ).toBe(true);
    expect(OpencodePromptRequestSchema.safeParse({ id: 'msg_1', text: 'hi' }).success).toBe(true);
    expect(OpencodePromptRequestSchema.safeParse({ text: 'hi' }).success).toBe(false);
  });
});

describe('internal callback contracts', () => {
  const schemas: Record<string, ZodType> = {
    RuntimeReadyRequest: RuntimeReadyRequestSchema,
    HeartbeatRequest: HeartbeatRequestSchema,
    PromptAcceptedRequest: PromptAcceptedRequestSchema,
    EventBatchRequest: EventBatchRequestSchema,
    IdleRequest: IdleRequestSchema,
  };

  it('validates representative internal fixtures', () => {
    for (const [name, schema] of Object.entries(schemas)) {
      const fixture = fixtures.internal[name];
      expect(fixture, `missing internal fixture ${name}`).toBeDefined();
      const result = schema.safeParse(fixture);
      expect(result.success, `${name}: ${JSON.stringify(result.error?.issues)}`).toBe(true);
    }
    expect(PromptAcceptedResponseSchema.safeParse({ action: 'continue' }).success).toBe(true);
    expect(PromptAcceptedResponseSchema.safeParse({ action: 'interrupt' }).success).toBe(true);
    expect(PromptAcceptedResponseSchema.safeParse({ action: 'drain_only' }).success).toBe(true);
    expect(PromptAcceptedResponseSchema.safeParse({ action: 'retry' }).success).toBe(false);
    expect(EventBatchResponseSchema.safeParse({ ackAgentSeq: 9, lastSeq: 12 }).success).toBe(true);
  });

  it('enforces contiguous agentSeq within a batch', () => {
    const batch = EventBatchRequestSchema.parse(fixtures.internal.EventBatchRequest);
    expect(batch.firstAgentSeq).toBe(7);
    expect(batch.lastAgentSeq).toBe(9);
    const gap = structuredClone(fixtures.internal.EventBatchRequest);
    if (!gap) throw new Error('missing batch fixture');
    const events = gap.events as Array<Record<string, unknown>>;
    if (events[2]) events[2].agentSeq = 10;
    gap.lastAgentSeq = 10;
    expect(EventBatchRequestSchema.safeParse(gap).success).toBe(false);

    const mismatch = { ...fixtures.internal.EventBatchRequest, lastAgentSeq: 10 };
    expect(EventBatchRequestSchema.safeParse(mismatch).success).toBe(false);
    const empty = { ...fixtures.internal.EventBatchRequest, events: [] };
    expect(EventBatchRequestSchema.safeParse(empty).success).toBe(false);
  });

  it('requires execution terminal events to be last in a batch', () => {
    const batch = EventBatchRequestSchema.parse(fixtures.internal.EventBatchRequest);
    expect(checkTerminalEventPlacement(batch.events)).toEqual({ ok: true });
    const nonTerminal = batch.events[1];
    if (!nonTerminal) throw new Error('missing nonterminal event');
    const misplaced = [...batch.events, nonTerminal].map((event, index) => ({
      ...event,
      agentSeq: batch.firstAgentSeq + index,
    }));
    expect(checkTerminalEventPlacement(misplaced)).toEqual({
      ok: false,
      code: 'AGENT_EVENT_AFTER_TERMINAL',
      index: misplaced.length - 1,
    });
    expect(checkTerminalEventPlacement(batch.events.slice(0, 2))).toEqual({ ok: true });
  });

  it('separates public Problem codes from internal Problem codes', () => {
    expect(ProblemSchema.safeParse(fixtures.valid.Problem).success).toBe(true);
    expect(
      ProblemSchema.safeParse({
        title: 'AGENT_SEQ_GAP',
        status: 409,
        code: 'AGENT_SEQ_GAP',
        requestId: 'req_1',
      }).success,
    ).toBe(false);
    expect(
      InternalProblemSchema.safeParse({
        title: 'AGENT_SEQ_GAP',
        status: 409,
        code: 'AGENT_SEQ_GAP',
        requestId: 'req_internal_1',
      }).success,
    ).toBe(true);
  });
});

describe('list cursor contracts', () => {
  const secret = 'test-cursor-secret';
  const payloads: ListCursorPayload[] = [
    {
      v: 1,
      resource: 'sessions',
      createdAt: '2026-12-18T00:00:00Z',
      id: SessionIdSchema.parse('ses_01JABCDEF123456789'),
      sort: 'created_at_desc',
      phase: 'idle',
    },
    {
      v: 1,
      resource: 'turns',
      sessionId: SessionIdSchema.parse('ses_01JABCDEF123456789'),
      createdAt: '2026-12-18T00:00:00Z',
      id: TurnIdSchema.parse('trn_01JHGFED987654321'),
      sort: 'created_at_desc',
    },
    {
      v: 1,
      resource: 'messages',
      sessionId: SessionIdSchema.parse('ses_01JABCDEF123456789'),
      createdAt: 1766016000000,
      id: 'msg_01JUSERMESSAGE000002',
      sort: 'desc',
    },
  ];

  it('round-trips each cursor with its scope', () => {
    const expectations = [
      { resource: 'sessions' as const, phase: 'idle' as const },
      {
        resource: 'turns' as const,
        sessionId: SessionIdSchema.parse('ses_01JABCDEF123456789'),
      },
      {
        resource: 'messages' as const,
        sessionId: SessionIdSchema.parse('ses_01JABCDEF123456789'),
        sort: 'desc' as const,
      },
    ];
    payloads.forEach((payload, index) => {
      const token = encodeListCursor(payload, secret);
      const decoded = decodeListCursor(token, secret, expectations[index]);
      expect(decoded).toEqual({ ok: true, payload });
    });
  });

  it('rejects tampering, wrong secret, malformed tokens, and scope mismatch', () => {
    const token = encodeListCursor(payloads[0] as ListCursorPayload, secret);
    expect(decodeListCursor(token, 'other-secret').ok).toBe(false);
    expect(decodeListCursor('not-a-cursor', secret).ok).toBe(false);
    expect(decodeListCursor('a.b.c', secret).ok).toBe(false);
    expect(decodeListCursor('', secret).ok).toBe(false);

    const [encoded, signature] = token.split('.');
    if (!encoded || !signature) throw new Error('invalid token');
    const flippedSignature = `${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    expect(decodeListCursor(`${encoded}.${flippedSignature}`, secret).ok).toBe(false);

    const decoded = decodeListCursor(token, secret);
    if (!decoded.ok) throw new Error('expected valid cursor');
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...decoded.payload, phase: 'busy' }),
      'utf8',
    ).toString('base64url');
    expect(decodeListCursor(`${tamperedPayload}.${signature}`, secret).ok).toBe(false);

    expect(decodeListCursor(token, secret, { resource: 'sessions', phase: null }).ok).toBe(false);
    expect(
      decodeListCursor(token, secret, {
        resource: 'turns',
        sessionId: SessionIdSchema.parse('ses_01JABCDEF000000001'),
      }).ok,
    ).toBe(false);
    const ascending = encodeListCursor(
      { ...payloads[2], sort: 'asc' } as ListCursorPayload,
      secret,
    );
    expect(
      decodeListCursor(ascending, secret, {
        resource: 'messages',
        sessionId: SessionIdSchema.parse('ses_01JABCDEF123456789'),
        sort: 'asc',
      }).ok,
    ).toBe(true);
    expect(() =>
      encodeListCursor(
        { ...payloads[2], sort: 'sideways' } as unknown as ListCursorPayload,
        secret,
      ),
    ).toThrow();
  });
});

describe('journal cursor contracts', () => {
  it('prefers Last-Event-ID and rejects invalid seq values', () => {
    expect(resolveJournalCursor({ lastEventId: '3', after: '1' })).toEqual({ ok: true, after: 3 });
    expect(resolveJournalCursor({ after: '2' })).toEqual({ ok: true, after: 2 });
    expect(resolveJournalCursor({})).toEqual({ ok: true, after: null });
    expect(resolveJournalCursor({ lastEventId: null, after: 0 })).toEqual({ ok: true, after: 0 });
    for (const invalid of ['-1', '1.5', 'abc', '', '1e2', ' 1']) {
      expect(resolveJournalCursor({ after: invalid }), invalid).toEqual({
        ok: false,
        code: 'INVALID_CURSOR',
      });
    }
    expect(resolveJournalCursor({ after: -1 })).toEqual({ ok: false, code: 'INVALID_CURSOR' });
  });

  it.each([
    {
      name: 'no cursor starts before seq 0',
      after: null,
      earliestSeq: 0,
      lastSeq: 5,
      expected: { ok: true, after: -1, lastSeq: 5 },
    },
    {
      name: 'after 0 reads next',
      after: 0,
      earliestSeq: 0,
      lastSeq: 5,
      expected: { ok: true, after: 0, lastSeq: 5 },
    },
    {
      name: 'after lastSeq waits',
      after: 5,
      earliestSeq: 0,
      lastSeq: 5,
      expected: { ok: true, after: 5, lastSeq: 5 },
    },
    {
      name: 'future cursor is invalid',
      after: 6,
      earliestSeq: 0,
      lastSeq: 5,
      expected: { ok: false, code: 'INVALID_CURSOR' },
    },
    {
      name: 'earliest boundary allowed',
      after: 2,
      earliestSeq: 3,
      lastSeq: 5,
      expected: { ok: true, after: 2, lastSeq: 5 },
    },
    {
      name: 'inside retained range allowed',
      after: 3,
      earliestSeq: 3,
      lastSeq: 5,
      expected: { ok: true, after: 3, lastSeq: 5 },
    },
    {
      name: 'before retained range expired',
      after: 1,
      earliestSeq: 3,
      lastSeq: 5,
      expected: { ok: false, code: 'JOURNAL_EXPIRED' },
    },
    {
      name: 'no cursor with trimmed journal expired',
      after: null,
      earliestSeq: 3,
      lastSeq: 5,
      expected: { ok: false, code: 'JOURNAL_EXPIRED' },
    },
    {
      name: 'empty journal after < lastSeq expired',
      after: 4,
      earliestSeq: null,
      lastSeq: 5,
      expected: { ok: false, code: 'JOURNAL_EXPIRED' },
    },
    {
      name: 'empty journal no cursor expired',
      after: null,
      earliestSeq: null,
      lastSeq: 5,
      expected: { ok: false, code: 'JOURNAL_EXPIRED' },
    },
    {
      name: 'empty journal after = lastSeq received',
      after: 5,
      earliestSeq: null,
      lastSeq: 5,
      expected: { ok: true, after: 5, lastSeq: 5 },
    },
    {
      name: 'empty journal future invalid',
      after: 6,
      earliestSeq: null,
      lastSeq: 5,
      expected: { ok: false, code: 'INVALID_CURSOR' },
    },
    {
      name: 'empty journal lastSeq 0 no cursor expired',
      after: null,
      earliestSeq: null,
      lastSeq: 0,
      expected: { ok: false, code: 'JOURNAL_EXPIRED' },
    },
    {
      name: 'empty journal lastSeq 0 after 0 ok',
      after: 0,
      earliestSeq: null,
      lastSeq: 0,
      expected: { ok: true, after: 0, lastSeq: 0 },
    },
    {
      name: 'single retained event after none ok',
      after: null,
      earliestSeq: 0,
      lastSeq: 0,
      expected: { ok: true, after: -1, lastSeq: 0 },
    },
  ])('$name', ({ after, earliestSeq, lastSeq, expected }) => {
    expect(evaluateJournalCursor({ after, earliestSeq, lastSeq })).toEqual(expected);
  });

  it('rejects negative cursor input and invalid lastSeq', () => {
    expect(evaluateJournalCursor({ after: -1, earliestSeq: 0, lastSeq: 0 })).toEqual({
      ok: false,
      code: 'INVALID_CURSOR',
    });
    expect(() => evaluateJournalCursor({ after: 0, earliestSeq: 0, lastSeq: -1 })).toThrow(
      RangeError,
    );
  });
});

describe('public DTO validation', () => {
  it('validates metadata limits and strict UpdateSessionRequest', () => {
    const hundred = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`k${index}`, 'v']),
    );
    expect(MetadataSchema.safeParse(hundred).success).toBe(true);
    expect(MetadataSchema.safeParse({ ...hundred, extra: 'v' }).success).toBe(false);
    expect(MetadataSchema.safeParse({ key: null }).success).toBe(false);
    expect(MetadataSchema.safeParse({ key: 'x'.repeat(4097) }).success).toBe(false);
    expect(UpdateSessionRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateSessionRequestSchema.safeParse({ metadata: null }).success).toBe(false);
    expect(UpdateSessionRequestSchema.safeParse({ title: 'renamed' }).success).toBe(true);
    expect(UpdateSessionRequestSchema.safeParse({ title: null }).success).toBe(true);
    expect(UpdateSessionRequestSchema.safeParse({ extra: 'x' }).success).toBe(false);
  });

  it('validates request schemas and repository/network rules', () => {
    expect(CreateSessionRequestSchema.safeParse({}).success).toBe(true);
    expect(CreateSessionRequestSchema.safeParse({ model: 'opencode-go/qwen3-coder' }).success).toBe(
      true,
    );
    expect(CreateSessionRequestSchema.safeParse({ model: 'invalid' }).success).toBe(false);
    expect(
      CreateSessionRequestSchema.safeParse({
        source: { type: 'git', url: 'https://token@github.com/example/repo' },
      }).success,
    ).toBe(false);
    expect(
      CreateSessionRequestSchema.safeParse({
        source: { type: 'git', url: 'https://github.com/example/repo?token=1' },
      }).success,
    ).toBe(false);
    expect(
      CreateSessionRequestSchema.safeParse({
        source: { type: 'git', url: 'http://github.com/example/repo' },
      }).success,
    ).toBe(false);
    expect(
      CreateSessionRequestSchema.safeParse({
        network: { domains: ['*.example.com'] },
      }).success,
    ).toBe(false);
    expect(
      CreateSessionRequestSchema.safeParse({
        network: { domains: ['example.com', 'example.com'] },
      }).success,
    ).toBe(false);
    expect(
      CreateSessionRequestSchema.safeParse({
        network: { domains: ['https://example.com'] },
      }).success,
    ).toBe(false);
    expect(DomainNameSchema.safeParse('registry.npmjs.org').success).toBe(true);
    expect(DomainNameSchema.safeParse('example.com:443').success).toBe(false);
    expect(DomainNameSchema.safeParse('example.com/path').success).toBe(false);
    expect(SendMessageRequestSchema.safeParse({ text: '' }).success).toBe(false);
    expect(SendMessageRequestSchema.safeParse({ text: 'x'.repeat(32001) }).success).toBe(false);
    expect(SendMessageRequestSchema.safeParse({ text: 'ok' }).success).toBe(true);
    expect(AbortRequestSchema.safeParse({}).success).toBe(true);
    expect(AbortRequestSchema.safeParse({ turnId: 'trn_01J', extra: true }).success).toBe(false);
  });

  it('enforces Runtime and Turn response invariants', () => {
    expect(RuntimeSchema.safeParse(fixtures.valid.RuntimeStopped).success).toBe(true);
    expect(
      RuntimeSchema.safeParse({ ...(fixtures.valid.RuntimeStopped as object), generation: 1 })
        .success,
    ).toBe(false);
    expect(RuntimeSchema.safeParse(fixtures.valid.Runtime).success).toBe(true);
    expect(VolumeSchema.safeParse(fixtures.valid.Volume).success).toBe(true);

    expect(TurnSchema.safeParse(fixtures.valid.TurnPending).success).toBe(true);
    expect(TurnSchema.safeParse(fixtures.valid.TurnCompleted).success).toBe(true);
    expect(
      TurnSchema.safeParse({
        ...(fixtures.valid.TurnCompleted as object),
        status: 'failed',
        failureReason: null,
      }).success,
    ).toBe(false);
    expect(
      TurnSchema.safeParse({
        ...(fixtures.valid.TurnFailed as object),
        endedAt: null,
      }).success,
    ).toBe(false);
    expect(
      TurnSchema.safeParse({
        ...(fixtures.valid.TurnPending as object),
        status: 'running',
        endedAt: '2026-12-18T00:03:00Z',
      }).success,
    ).toBe(false);
    expect(
      TurnSchema.safeParse({
        ...(fixtures.valid.TurnCompleted as object),
        opencodeAssistantMessageIds: ['msg_1', 'msg_1'],
      }).success,
    ).toBe(false);
    expect(
      ProblemSchema.safeParse({ ...(fixtures.valid.Problem as object), extra: true }).success,
    ).toBe(false);
    expect(
      ProblemSchema.safeParse({ ...(fixtures.valid.Problem as object), status: 399 }).success,
    ).toBe(false);
  });

  it('validates canonical message union', () => {
    const list = fixtures.valid.MessageList as { items: unknown[] };
    expect(MessageSchema.safeParse(list.items[0]).success).toBe(true);
    expect(MessageSchema.safeParse(list.items[1]).success).toBe(true);
    expect(
      MessageSchema.safeParse({
        id: 'msg_1',
        type: 'system',
        content: [{ type: 'text', text: 'x' }],
        time: { created: 1 },
      }).success,
    ).toBe(false);
    expect(
      MessageSchema.safeParse({
        id: 'msg_1',
        type: 'user',
        content: [{ type: 'text', text: 'x' }],
        time: { created: 1 },
        extraField: { kept: true },
      }).success,
    ).toBe(true);
  });
});
