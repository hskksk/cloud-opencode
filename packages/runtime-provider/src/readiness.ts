import type { RuntimeClock } from './clock.js';
import { ProviderError } from './errors.js';

export interface AgentReadinessProbe {
  /** True only when runtime-agent health and OpenCode readiness are both confirmed. */
  isReady(endpoint: string, runtimeToken: string): Promise<boolean>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readOpencodeReadyFromStatus(body: unknown): boolean {
  if (!isRecord(body)) return false;
  if (body.opencodeReady === true) return true;
  const opencode = body.opencode;
  return isRecord(opencode) && opencode.ready === true;
}

async function fetchReady(
  url: string,
  runtimeToken: string,
  timeoutMs: number,
): Promise<Response | null> {
  try {
    return await fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${runtimeToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
}

/**
 * Default HTTP probe for runtime-agent. `/internal/health` is liveness and
 * `/internal/status` must report OpenCode readiness before a Runtime is usable.
 */
export const httpAgentReadinessProbe: AgentReadinessProbe = {
  async isReady(endpoint: string, runtimeToken: string): Promise<boolean> {
    const base = endpoint.replace(/\/+$/, '');
    const health = await fetchReady(`${base}/internal/health`, runtimeToken, 5_000);
    if (health === null || !health.ok) return false;
    const status = await fetchReady(`${base}/internal/status`, runtimeToken, 5_000);
    if (status === null || !status.ok) return false;
    try {
      return readOpencodeReadyFromStatus(await status.json());
    } catch {
      return false;
    }
  },
};

export interface WaitForAgentReadyParams {
  endpoint: string;
  runtimeToken: string;
  timeoutMs: number;
  pollIntervalMs: number;
  clock: RuntimeClock;
  probe?: AgentReadinessProbe;
}

export async function waitForAgentReady(params: WaitForAgentReadyParams): Promise<void> {
  const probe = params.probe ?? httpAgentReadinessProbe;
  const deadline = params.clock.now().getTime() + params.timeoutMs;
  for (;;) {
    let ready: boolean;
    try {
      ready = await probe.isReady(params.endpoint, params.runtimeToken);
    } catch {
      ready = false;
    }
    if (ready) return;
    if (params.clock.now().getTime() >= deadline) {
      throw new ProviderError(
        'RUNTIME_NOT_READY',
        'runtime-agent health and OpenCode readiness were not confirmed before the deadline',
        { retryable: true },
      );
    }
    await params.clock.sleep(params.pollIntervalMs);
  }
}
