import type { OpenCodeV2Event } from '@cloud-opencode/opencode-adapter';
import { delayAbortable } from '../util/async.js';

export interface EventSubscriptionOptions {
  subscribe(signal: AbortSignal): AsyncIterable<OpenCodeV2Event>;
  onEvent(event: OpenCodeV2Event): Promise<void> | void;
  onConnected?(): Promise<void> | void;
  onDisconnected?(): void;
  reconnectDelayMs: number;
}

/**
 * Keeps GET /api/event subscribed for the lifetime of the agent. The live stream is
 * volatile; callers resync through the durable log on reconnects. Reconnect attempts stop
 * immediately when stop() is called.
 */
export class OpenCodeEventSubscription {
  private readonly options: EventSubscriptionOptions;
  private stopRequested = false;
  private running = false;
  private connected = false;
  private loopPromise: Promise<void> | null = null;
  private currentAbort: AbortController | null = null;
  private stopController = new AbortController();
  private connectedWaiters: Array<{
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(options: EventSubscriptionOptions) {
    this.options = options;
  }

  start(): void {
    if (this.loopPromise !== null) {
      return;
    }
    this.stopRequested = false;
    this.running = true;
    this.loopPromise = this.runLoop();
  }

  private rejectConnectedWaiters(message: string): void {
    for (const waiter of this.connectedWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
  }

  waitForConnected(timeoutMs: number): Promise<void> {
    if (this.connected) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.connectedWaiters.findIndex((item) => item.timer === timer);
        if (index >= 0) {
          this.connectedWaiters.splice(index, 1);
        }
        reject(new Error('Timed out waiting for OpenCode server.connected'));
      }, timeoutMs);
      this.connectedWaiters.push({ resolve, reject, timer });
    });
  }

  isConnected(): boolean {
    return this.connected;
  }

  private async runLoop(): Promise<void> {
    while (!this.stopRequested) {
      const abort = new AbortController();
      this.currentAbort = abort;
      try {
        for await (const event of this.options.subscribe(abort.signal)) {
          if (this.stopRequested) {
            break;
          }
          if (event.type === 'server.connected') {
            this.connected = true;
            for (const waiter of this.connectedWaiters.splice(0)) {
              clearTimeout(waiter.timer);
              waiter.resolve();
            }
            if (this.options.onConnected !== undefined) {
              try {
                await this.options.onConnected();
              } catch {
                // Reconnect loop remains alive even when a resync callback fails.
              }
            }
            continue;
          }
          try {
            await this.options.onEvent(event);
          } catch {
            // A malformed or unpersistable event must not tear down the subscription loop;
            // durable log reconciliation and CP reconcile handle incomplete turns.
          }
          if (this.stopRequested) {
            break;
          }
        }
      } catch {
        // Transport errors and aborts are handled by the reconnect loop below.
      } finally {
        this.currentAbort = null;
        if (this.connected && !this.stopRequested) {
          this.connected = false;
          this.options.onDisconnected?.();
        }
      }
      if (this.stopRequested) {
        break;
      }
      await delayAbortable(this.options.reconnectDelayMs, this.stopController.signal);
    }
    this.running = false;
    this.connected = false;
  }

  async stop(): Promise<void> {
    if (this.loopPromise === null) {
      return;
    }
    this.stopRequested = true;
    this.stopController.abort();
    this.currentAbort?.abort();
    this.rejectConnectedWaiters('OpenCode event subscription stopped');
    await this.loopPromise;
    this.loopPromise = null;
    this.running = false;
    this.connected = false;
  }

  isRunning(): boolean {
    return this.running;
  }
}
