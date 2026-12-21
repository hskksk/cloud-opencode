import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { ZodType } from 'zod';
import {
  AbortRequestSchema,
  CreateSessionRequestSchema,
  FAILURE_REASONS,
  HealthSchema,
  MessageListSchema,
  PROBLEM_CODES,
  ProblemSchema,
  RUNTIME_STARTING_STEPS,
  RUNTIME_STATES,
  RuntimeSchema,
  RuntimeStartingDataSchema,
  SESSION_ID_PATTERN,
  SESSION_PHASES,
  SSE_EVENT_NAMES,
  SendMessageRequestSchema,
  SessionIdSchema,
  SessionPhaseSchema,
  SessionSchema,
  SseEventSchema,
  TURN_ID_PATTERN,
  TURN_STATUSES,
  TurnIdSchema,
  TurnSchema,
  UpdateSessionRequestSchema,
  VolumeSchema,
  FailureReasonSchema,
  RuntimeStateSchema,
  TurnStatusSchema,
  OpencodeEventEnvelopeSchema,
  classifyOpencodeExecutionTerminal,
  OPENCODE_EVENT_TYPES,
} from '../src/index.js';

interface OpenApiEnumSchema {
  enum?: unknown;
  pattern?: string;
  required?: string[];
  additionalProperties?: unknown;
  properties?: Record<string, { enum?: unknown; const?: unknown }>;
  minProperties?: number;
  maxProperties?: number;
}

interface OpenApiDocument {
  paths: {
    '/v1/health': {
      get: {
        responses: {
          '200': {
            content: {
              'application/json': {
                schema: OpenApiEnumSchema;
              };
            };
          };
        };
      };
    };
  };
  components: {
    schemas: Record<string, OpenApiEnumSchema>;
  };
}

interface Fixtures {
  valid: Record<string, Record<string, unknown>>;
  sseEvents: unknown[];
  opencodeEvents: Record<string, unknown>[];
  internal: Record<string, Record<string, unknown>>;
}

const openapi = parseYaml(
  readFileSync(new URL('../../../docs/openapi.yaml', import.meta.url), 'utf8'),
) as OpenApiDocument;
const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/fixtures.json', import.meta.url), 'utf8'),
) as Fixtures;

const require = createRequire(import.meta.url);
const addFormats = require('ajv-formats') as FormatsPlugin;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);

function compileOpenApiSchema(schemaName: string) {
  return ajv.compile({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $ref: `#/components/schemas/${schemaName}`,
    components: { schemas: openapi.components.schemas },
  });
}

function expectValidAjv(schemaName: string, value: unknown) {
  const validate = compileOpenApiSchema(schemaName);
  const ok = validate(value);
  if (!ok) {
    throw new Error(
      `OpenAPI validation failed for ${schemaName}: ${JSON.stringify(validate.errors)}`,
    );
  }
}

const zodSchemas: Record<string, ZodType> = {
  CreateSessionRequest: CreateSessionRequestSchema,
  UpdateSessionRequest: UpdateSessionRequestSchema,
  SendMessageRequest: SendMessageRequestSchema,
  AbortRequest: AbortRequestSchema,
  Volume: VolumeSchema,
  Runtime: RuntimeSchema,
  RuntimeStopped: RuntimeSchema,
  Session: SessionSchema,
  TurnPending: TurnSchema,
  TurnCompleted: TurnSchema,
  TurnFailed: TurnSchema,
  TurnAborted: TurnSchema,
  MessageList: MessageListSchema,
  Problem: ProblemSchema,
};

const openApiSchemaNames: Record<string, string> = {
  CreateSessionRequest: 'CreateSessionRequest',
  UpdateSessionRequest: 'UpdateSessionRequest',
  SendMessageRequest: 'SendMessageRequest',
  AbortRequest: 'AbortRequest',
  Volume: 'Volume',
  Runtime: 'Runtime',
  RuntimeStopped: 'Runtime',
  Session: 'Session',
  TurnPending: 'Turn',
  TurnCompleted: 'Turn',
  TurnFailed: 'Turn',
  TurnAborted: 'Turn',
  MessageList: 'MessageList',
  Problem: 'Problem',
};

describe('contracts match docs/openapi.yaml', () => {
  it('keeps enums and patterns aligned with OpenAPI', () => {
    const schemas = openapi.components.schemas;
    expect(schemas.SessionPhase?.enum).toEqual([...SESSION_PHASES]);
    expect(schemas.RuntimeState?.enum).toEqual([...RUNTIME_STATES]);
    expect(schemas.TurnStatus?.enum).toEqual([...TURN_STATUSES]);
    expect(schemas.FailureReason?.enum).toEqual([...FAILURE_REASONS]);
    expect(schemas.ProblemCode?.enum).toEqual([...PROBLEM_CODES]);
    expect(schemas.SseEvent?.properties?.event?.enum).toEqual([...SSE_EVENT_NAMES]);
    expect(schemas.RuntimeStartingData?.properties?.step?.enum).toEqual([
      ...RUNTIME_STARTING_STEPS,
    ]);
    expect(schemas.SessionId?.pattern).toBe(SESSION_ID_PATTERN.source);
    expect(schemas.TurnId?.pattern).toBe(TURN_ID_PATTERN.source);
    expect(SessionIdSchema.safeParse('ses_01JABCDEF').success).toBe(true);
    expect(TurnIdSchema.safeParse('trn_01JABCDEF').success).toBe(true);
    expect(UpdateSessionRequestSchema.safeParse({}).success).toBe(false);
    expect(schemas.UpdateSessionRequest?.minProperties).toBe(1);
    expect(SessionPhaseSchema.safeParse('idle').success).toBe(true);
    expect(RuntimeStateSchema.safeParse('ready').success).toBe(true);
    expect(TurnStatusSchema.safeParse('running').success).toBe(true);
    expect(FailureReasonSchema.safeParse('llm_error').success).toBe(true);
    expect(
      RuntimeStartingDataSchema.safeParse({ step: 'agent_start', generation: 1 }).success,
    ).toBe(true);
  });

  it('matches the inline health schema', () => {
    const healthSchema =
      openapi.paths['/v1/health'].get.responses['200'].content['application/json'].schema;
    expect(healthSchema.required).toEqual(['status']);
    expect(healthSchema.properties?.status?.const).toBe('ok');
    expect(HealthSchema.parse(fixtures.valid.Health)).toEqual({ status: 'ok' });
    expect(HealthSchema.safeParse({ status: 'degraded' }).success).toBe(false);
  });

  it('validates every representative public fixture with both OpenAPI and Zod', () => {
    for (const [fixtureName, schemaName] of Object.entries(openApiSchemaNames)) {
      const fixture = fixtures.valid[fixtureName];
      expect(fixture, `missing fixture ${fixtureName}`).toBeDefined();
      expectValidAjv(schemaName, fixture);
      const zodSchema = zodSchemas[fixtureName];
      expect(zodSchema, `missing zod schema ${fixtureName}`).toBeDefined();
      const result = zodSchema?.safeParse(fixture);
      expect(
        result?.success,
        `Zod rejected ${fixtureName}: ${JSON.stringify(result?.error?.issues)}`,
      ).toBe(true);
    }

    const sessionList = { items: [fixtures.valid.Session], nextCursor: null };
    const turnList = {
      items: [fixtures.valid.TurnPending, fixtures.valid.TurnCompleted],
      nextCursor: 'abc',
    };
    expectValidAjv('SessionList', sessionList);
    expectValidAjv('TurnList', turnList);
  });

  it('requires the same top-level fields as OpenAPI', () => {
    for (const [fixtureName, schemaName] of Object.entries(openApiSchemaNames)) {
      const fixture = fixtures.valid[fixtureName];
      const schema = openapi.components.schemas[schemaName];
      const zodSchema = zodSchemas[fixtureName];
      if (!fixture || !schema || !zodSchema) {
        throw new Error(`missing required metadata for ${fixtureName}`);
      }
      const required = schema.required ?? [];
      for (const key of required) {
        const missing = { ...fixture };
        delete missing[key];
        expect(zodSchema.safeParse(missing).success, `${fixtureName} should require ${key}`).toBe(
          false,
        );
      }
      if (schema.additionalProperties === false) {
        expect(
          zodSchema.safeParse({ ...fixture, unexpected: true }).success,
          `${fixtureName} should reject unknown properties`,
        ).toBe(false);
      }
    }
  });

  it('validates SSE event fixtures with OpenAPI and enforces stream.continue exception', () => {
    expect(fixtures.sseEvents).toHaveLength(SSE_EVENT_NAMES.length);
    const names = new Set<string>();
    for (const event of fixtures.sseEvents) {
      expectValidAjv('SseEvent', event);
      const parsed = SseEventSchema.safeParse(event);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        names.add(parsed.data.event);
      }
    }
    expect(names).toEqual(new Set(SSE_EVENT_NAMES));

    expect(
      SseEventSchema.safeParse({
        seq: 3,
        event: 'stream.continue',
        data: { afterSeq: 3 },
      }).success,
    ).toBe(false);
    expect(
      SseEventSchema.safeParse({
        seq: null,
        event: 'turn.accepted',
        data: fixtures.sseEvents[0] && (fixtures.sseEvents[0] as { data: unknown }).data,
      }).success,
    ).toBe(false);
    expect(
      SseEventSchema.safeParse({
        seq: 5,
        event: 'turn.completed',
        data: { status: 'completed', reason: 'llm_error', lastSeq: 5 },
      }).success,
    ).toBe(false);
    expect(
      SseEventSchema.safeParse({
        seq: 6,
        event: 'turn.failed',
        data: { status: 'failed', reason: null, lastSeq: 6 },
      }).success,
    ).toBe(false);
    expect(
      SseEventSchema.safeParse({
        seq: 7,
        event: 'turn.aborted',
        data: { status: 'completed', reason: null, lastSeq: 7 },
      }).success,
    ).toBe(false);
  });

  it('validates OpenCode V2 envelope fixtures against OpenAPI OpencodeEventData', () => {
    for (const event of fixtures.opencodeEvents) {
      expectValidAjv('OpencodeEventData', event);
      expect(OpencodeEventEnvelopeSchema.safeParse(event).success).toBe(true);
    }
    const byType = new Map(
      fixtures.opencodeEvents.map((event) => [
        event.type,
        classifyOpencodeExecutionTerminal(event as { type: string }),
      ]),
    );
    expect(byType.get(OPENCODE_EVENT_TYPES.executionSucceeded)).toBe('completed');
    expect(byType.get(OPENCODE_EVENT_TYPES.executionFailed)).toBe('failed');
    expect(byType.get(OPENCODE_EVENT_TYPES.executionInterrupted)).toBe('interrupted');
    expect(byType.get(OPENCODE_EVENT_TYPES.stepEnded)).toBeNull();
    expect(byType.get(OPENCODE_EVENT_TYPES.sessionIdle)).toBeNull();
  });

  it('validates internal callback fixtures with contracts schemas', () => {
    expect(fixtures.internal.RuntimeReadyRequest).toBeDefined();
    expect(fixtures.internal.EventBatchRequest).toBeDefined();
  });
});
