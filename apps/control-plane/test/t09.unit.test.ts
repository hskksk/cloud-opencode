import { describe, expect, it } from 'vitest';
import {
  NoopRealtimeWakeService,
  SupabaseRealtimeWakeService,
  createRealtimeWakeServiceFromEnv,
} from '../src/t09/realtime.js';
import { internalProblemResponse, InternalApiError } from '../src/t09/errors.js';

describe('T09 Realtime wake-up boundary', () => {
  it('publishes only turnId/lastSeq to the server-side Supabase Broadcast endpoint', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const service = new SupabaseRealtimeWakeService({
      url: 'https://project.supabase.test/',
      secretKey: 'sb_secret_top_secret_key',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init });
        return new Response('{}', { status: 200 });
      },
    });
    await service.publishWake({ turnId: 'trn_wake_1', lastSeq: 7 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://project.supabase.test/realtime/v1/api/broadcast');
    expect(calls[0]?.init?.method).toBe('POST');
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.apikey).toBe('sb_secret_top_secret_key');
    const body = JSON.parse(String(calls[0]?.init?.body)) as {
      messages: Array<{ topic: string; event: string; payload: unknown }>;
    };
    expect(body).toEqual({
      messages: [
        {
          topic: 'turn:trn_wake_1',
          event: 'turn.wake',
          payload: { turnId: 'trn_wake_1', lastSeq: 7 },
        },
      ],
    });
    expect(JSON.stringify(body)).not.toContain('sb_secret_top_secret_key');
  });

  it('fails publish without exposing the secret and falls back to noop without config', async () => {
    const failing = new SupabaseRealtimeWakeService({
      url: 'https://project.supabase.test',
      secretKey: 'sb_secret_do_not_leak',
      fetch: async () => new Response('nope', { status: 500 }),
    });
    await expect(failing.publishWake({ turnId: 'trn_fail', lastSeq: 1 })).rejects.toThrow(
      /status 500/,
    );
    try {
      await failing.publishWake({ turnId: 'trn_fail', lastSeq: 1 });
    } catch (error) {
      expect(String(error)).not.toContain('sb_secret_do_not_leak');
    }
    expect(createRealtimeWakeServiceFromEnv({ url: null, secretKey: null })).toBeInstanceOf(
      NoopRealtimeWakeService,
    );
  });

  it('renders RFC 9457-style internal problems for stable internal codes', async () => {
    const response = internalProblemResponse(
      'req_internal_1',
      new InternalApiError('AGENT_SEQ_GAP', { detail: 'gap' }),
    );
    expect(response.status).toBe(409);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(await response.json()).toMatchObject({
      code: 'AGENT_SEQ_GAP',
      status: 409,
      requestId: 'req_internal_1',
      detail: 'gap',
    });
  });
});
