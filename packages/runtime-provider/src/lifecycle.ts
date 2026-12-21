import { isProviderError, ProviderError } from './errors.js';
import type {
  EnsureRuntimeInput,
  RuntimeHandle,
  RuntimeProvider,
  RuntimeRef,
  RuntimeStatus,
  VolumeProvider,
  VolumeRef,
} from './types.js';
import { systemClock, type RuntimeClock } from './clock.js';

export type LifecycleState =
  'idle' | 'running' | 'error' | 'stopping' | 'stopped' | 'deleting' | 'deleted';

export interface LifecycleTrackedState {
  currentGeneration: number | null;
  currentRuntimeId: string | null;
  state: LifecycleState;
  stopConfirmed: boolean;
  deletionConfirmed: boolean;
  handle: RuntimeHandle | null;
}

export interface RuntimeLifecycleOptions {
  clock?: RuntimeClock;
  deletePollIntervalMs?: number;
  deleteTimeoutMs?: number;
}

export interface WaitForDeletedOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

/**
 * Generation-aware lifecycle gate around RuntimeProvider / VolumeProvider.
 * The Control Plane remains the source of truth in DB; this class models the
 * required serialization rules (stale generations, stop confirmation before
 * a new generation, asynchronous delete confirmation) for workers and tests.
 */
export class RuntimeLifecycle {
  private readonly runtime: RuntimeProvider;
  private readonly volumes: VolumeProvider;
  private readonly clock: RuntimeClock;
  private readonly deletePollIntervalMs: number;
  private readonly deleteTimeoutMs: number;
  private readonly tracked = new Map<string, LifecycleTrackedState>();

  constructor(
    runtime: RuntimeProvider,
    volumes: VolumeProvider,
    options: RuntimeLifecycleOptions = {},
  ) {
    this.runtime = runtime;
    this.volumes = volumes;
    this.clock = options.clock ?? systemClock;
    this.deletePollIntervalMs = options.deletePollIntervalMs ?? 1_000;
    this.deleteTimeoutMs = options.deleteTimeoutMs ?? 5 * 60_000;
  }

  private stateFor(sandboxName: string): LifecycleTrackedState {
    const existing = this.tracked.get(sandboxName);
    if (existing) return existing;
    const created: LifecycleTrackedState = {
      currentGeneration: null,
      currentRuntimeId: null,
      state: 'idle',
      stopConfirmed: false,
      deletionConfirmed: false,
      handle: null,
    };
    this.tracked.set(sandboxName, created);
    return created;
  }

  getTrackedState(sandboxName: string): Readonly<LifecycleTrackedState> | null {
    const state = this.tracked.get(sandboxName);
    if (!state) return null;
    return { ...state, handle: state.handle ? { ...state.handle } : null };
  }

  async ensureRunning(input: EnsureRuntimeInput): Promise<RuntimeHandle> {
    const ref = input.ref;
    const tracked = this.stateFor(ref.sandboxName);
    if (tracked.currentGeneration !== null && ref.generation < tracked.currentGeneration) {
      throw new ProviderError(
        'STALE_RUNTIME_GENERATION',
        `Runtime generation ${ref.generation} is older than ${tracked.currentGeneration}`,
      );
    }
    if (tracked.state === 'deleting') {
      throw new ProviderError('RUNTIME_DELETE_PENDING', 'Sandbox deletion is still in progress');
    }
    if (tracked.state === 'deleted') {
      throw new ProviderError('RUNTIME_ALREADY_DELETED', 'Sandbox has already been deleted');
    }
    if (
      tracked.currentGeneration === ref.generation &&
      tracked.currentRuntimeId !== null &&
      tracked.currentRuntimeId !== ref.runtimeId
    ) {
      throw new ProviderError(
        'RUNTIME_GENERATION_CONFLICT',
        'A different Runtime already exists for this generation',
      );
    }
    if (tracked.currentGeneration !== null && ref.generation > tracked.currentGeneration) {
      if (tracked.state === 'stopping') {
        throw new ProviderError(
          'RUNTIME_STOP_NOT_CONFIRMED',
          'Cannot start a new generation before the previous stop is confirmed',
          { retryable: true },
        );
      }
      if (tracked.state !== 'stopped' || !tracked.stopConfirmed) {
        throw new ProviderError(
          'RUNTIME_STOP_NOT_CONFIRMED',
          'Previous Runtime generation is not confirmed stopped',
          { retryable: true },
        );
      }
    }
    if (tracked.currentGeneration === ref.generation && tracked.state === 'stopping') {
      throw new ProviderError(
        'RUNTIME_STOP_NOT_CONFIRMED',
        'Runtime is still stopping; wait for stop confirmation',
        { retryable: true },
      );
    }
    if (tracked.currentGeneration === ref.generation && tracked.state === 'stopped') {
      throw new ProviderError(
        'STALE_RUNTIME_GENERATION',
        'Stopped Runtime generation cannot be restarted; start the next generation',
      );
    }

    const handle = await this.runtime.ensureRunning(input);
    tracked.currentGeneration = handle.generation;
    tracked.currentRuntimeId = handle.runtimeId;
    tracked.state = 'running';
    tracked.stopConfirmed = false;
    tracked.deletionConfirmed = false;
    tracked.handle = handle;
    return handle;
  }

  async extendTimeout(ref: RuntimeRef, ms: number): Promise<void> {
    const tracked = this.requireCurrentGeneration(ref);
    if (tracked !== null) {
      if (tracked.state !== 'running') {
        if (tracked.state === 'stopping') {
          throw new ProviderError('RUNTIME_STOPPING', 'Runtime is stopping');
        }
        if (tracked.state === 'deleting' || tracked.state === 'deleted') {
          throw new ProviderError('RUNTIME_DELETE_PENDING', 'Runtime is being deleted');
        }
        throw new ProviderError('RUNTIME_NOT_RUNNING', 'Runtime is not running');
      }
    }
    await this.runtime.extendTimeout(ref, ms);
  }

  async stop(ref: RuntimeRef): Promise<void> {
    const tracked = this.requireCurrentGeneration(ref);
    const state = tracked ?? this.stateFor(ref.sandboxName);
    if (
      state.currentGeneration === ref.generation &&
      state.currentRuntimeId !== null &&
      state.currentRuntimeId !== ref.runtimeId
    ) {
      throw new ProviderError('RUNTIME_ID_MISMATCH', 'Runtime ID does not match');
    }
    if (
      state.state === 'stopped' &&
      state.stopConfirmed &&
      state.currentGeneration === ref.generation
    ) {
      return;
    }
    if (state.state === 'deleted') return;

    state.state = 'stopping';
    state.stopConfirmed = false;
    state.handle = null;
    try {
      await this.runtime.stop(ref);
    } catch (error) {
      if (isProviderError(error)) throw error;
      throw new ProviderError('RUNTIME_STOP_NOT_CONFIRMED', 'Sandbox stop was not confirmed', {
        cause: error,
        retryable: true,
      });
    }

    let status: RuntimeStatus;
    try {
      status = await this.runtime.describe(ref);
    } catch (error) {
      throw new ProviderError(
        'RUNTIME_STOP_NOT_CONFIRMED',
        'Failed to confirm Sandbox stop with describe',
        { cause: error, retryable: true },
      );
    }
    const confirmed =
      !status.exists ||
      status.state === 'missing' ||
      status.state === 'stopped' ||
      status.state === 'error';
    if (!confirmed) {
      throw new ProviderError(
        'RUNTIME_STOP_NOT_CONFIRMED',
        `Sandbox is still ${status.state} after stop`,
        { retryable: true },
      );
    }
    state.state = 'stopped';
    state.stopConfirmed = true;
    state.currentGeneration = ref.generation;
    state.currentRuntimeId = ref.runtimeId;
    state.handle = null;
  }

  async delete(ref: RuntimeRef): Promise<void> {
    const tracked = this.requireCurrentGeneration(ref);
    const state = tracked ?? this.stateFor(ref.sandboxName);
    if (
      state.currentGeneration === ref.generation &&
      state.currentRuntimeId !== null &&
      state.currentRuntimeId !== ref.runtimeId
    ) {
      throw new ProviderError('RUNTIME_ID_MISMATCH', 'Runtime ID does not match');
    }
    if (state.state === 'deleted' && state.deletionConfirmed) return;

    state.state = 'deleting';
    state.stopConfirmed = false;
    state.deletionConfirmed = false;
    state.handle = null;
    state.currentGeneration =
      state.currentGeneration === null ? ref.generation : state.currentGeneration;
    await this.runtime.delete(ref);
  }

  async confirmDeleted(ref: RuntimeRef): Promise<boolean> {
    const state = this.stateFor(ref.sandboxName);
    const confirmed = await this.runtime.confirmDeleted(ref);
    if (confirmed) {
      state.state = 'deleted';
      state.deletionConfirmed = true;
      state.stopConfirmed = true;
      state.currentGeneration =
        state.currentGeneration === null ? ref.generation : state.currentGeneration;
      state.currentRuntimeId = state.currentRuntimeId ?? ref.runtimeId;
      state.handle = null;
    }
    return confirmed;
  }

  async waitForDeleted(ref: RuntimeRef, options: WaitForDeletedOptions = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? this.deleteTimeoutMs;
    const pollIntervalMs = options.pollIntervalMs ?? this.deletePollIntervalMs;
    const deadline = this.clock.now().getTime() + timeoutMs;
    for (;;) {
      if (await this.confirmDeleted(ref)) return;
      if (this.clock.now().getTime() >= deadline) {
        throw new ProviderError(
          'RUNTIME_DELETE_PENDING',
          'Sandbox and snapshot deletion was not confirmed before the deadline',
          { retryable: true },
        );
      }
      await this.clock.sleep(pollIntervalMs);
    }
  }

  /** Delete Drive only after Runtime/Sandbox/Snapshot deletion and unmount are confirmed. */
  async deleteVolumeAfterRuntimeDeleted(
    runtimeRef: RuntimeRef,
    volumeRef: VolumeRef,
  ): Promise<void> {
    if (runtimeRef.sessionId !== volumeRef.sessionId) {
      throw new ProviderError(
        'INVALID_ARGUMENT',
        'Runtime and Volume belong to different sessions',
      );
    }
    if (!(await this.confirmDeleted(runtimeRef))) {
      throw new ProviderError(
        'RUNTIME_DELETE_PENDING',
        'Cannot delete Drive before Sandbox and snapshots are absent',
        { retryable: true },
      );
    }
    const status = await this.volumes.describe(volumeRef);
    if (!status.exists) return;
    if (
      status.attachedReadWrite ||
      status.currentSandboxName !== null ||
      status.currentSessionId !== null
    ) {
      throw new ProviderError('VOLUME_IN_USE', 'Drive still has a read-write mount');
    }
    await this.volumes.delete(volumeRef);
    const after = await this.volumes.describe(volumeRef);
    if (after.exists) {
      throw new ProviderError(
        'RUNTIME_DELETE_PENDING',
        'Drive deletion was accepted but absence is not confirmed',
        { retryable: true },
      );
    }
  }

  private requireCurrentGeneration(ref: RuntimeRef): LifecycleTrackedState | null {
    const tracked = this.tracked.get(ref.sandboxName);
    if (!tracked) return null;
    if (tracked.currentGeneration !== null && ref.generation < tracked.currentGeneration) {
      throw new ProviderError(
        'STALE_RUNTIME_GENERATION',
        `Runtime generation ${ref.generation} is older than ${tracked.currentGeneration}`,
      );
    }
    if (
      tracked.currentGeneration !== null &&
      ref.generation > tracked.currentGeneration &&
      tracked.state !== 'deleted'
    ) {
      throw new ProviderError(
        'STALE_RUNTIME_GENERATION',
        `Runtime generation ${ref.generation} does not match current generation ${tracked.currentGeneration}`,
      );
    }
    return tracked;
  }
}
