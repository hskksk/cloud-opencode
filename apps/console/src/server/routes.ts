import {
  AbortRequestSchema,
  CreateSessionRequestSchema,
  HealthSchema,
  MessageListSchema,
  RuntimeSchema,
  SendMessageRequestSchema,
  SessionListResponseSchema,
  SessionResponseSchema,
  TurnListSchema,
  TurnSchema,
  UpdateSessionRequestSchema,
} from '@cloud-opencode/contracts/public-api';
import { SessionIdSchema, TurnIdSchema } from '@cloud-opencode/contracts/id-schemas';

const routes = {
  'GET health': { response: HealthSchema, status: 200 },
  'GET sessions': {
    response: SessionListResponseSchema,
    status: 200,
    query: ['limit', 'cursor', 'phase'],
  },
  'POST sessions': {
    body: CreateSessionRequestSchema,
    response: SessionResponseSchema,
    status: 201,
  },
  'GET sessions/:session': { response: SessionResponseSchema, status: 200 },
  'PATCH sessions/:session': {
    body: UpdateSessionRequestSchema,
    response: SessionResponseSchema,
    status: 200,
  },
  'DELETE sessions/:session': { response: SessionResponseSchema, status: 202 },
  'GET sessions/:session/messages': {
    response: MessageListSchema,
    status: 200,
    query: ['limit', 'cursor', 'order'],
  },
  'POST sessions/:session/messages': {
    body: SendMessageRequestSchema,
    response: TurnSchema,
    status: 202,
  },
  'GET sessions/:session/turns': {
    response: TurnListSchema,
    status: 200,
    query: ['limit', 'cursor'],
  },
  'GET sessions/:session/turns/:turn': { response: TurnSchema, status: 200 },
  'GET sessions/:session/turns/:turn/events': { status: 200, query: ['after'], stream: true },
  'POST sessions/:session/abort': { body: AbortRequestSchema, response: TurnSchema, status: 202 },
  'GET sessions/:session/runtime': { response: RuntimeSchema, status: 200 },
  'POST sessions/:session/runtime/start': { response: RuntimeSchema, status: 202 },
  'POST sessions/:session/runtime/stop': { response: RuntimeSchema, status: 202 },
};

type Validator = {
  safeParse(input: unknown): { success: true; data: unknown } | { success: false };
};
type Route = {
  status: number;
  body?: Validator;
  response?: Validator;
  query?: string[];
  stream?: boolean;
};

export function findRoute(method: string, path: string[]): Route | undefined {
  for (const [key, route] of Object.entries(routes)) {
    const [verb, pattern] = key.split(' ');
    const parts = pattern!.split('/');
    if (method !== verb || parts.length !== path.length) continue;
    const matches = parts.every((part, index) => {
      const value = path[index];
      if (part === ':session') return SessionIdSchema.safeParse(value).success;
      if (part === ':turn') return TurnIdSchema.safeParse(value).success;
      return part === value;
    });
    if (matches) return route;
  }
}
