import { randomUUID } from 'node:crypto';

export type ScanControl = 'cancel';
export type ScanOperationState = 'queued' | 'running' | 'cancelling' | 'completed' | 'cancelled' | 'failed';

export interface ScanOperationSnapshot {
  id: string;
  state: ScanOperationState;
  controls: ScanControl[];
}

export class ScanCancelledError extends Error {
  constructor(message = 'Scan operation was cancelled.') {
    super(message);
    this.name = 'ScanCancelledError';
  }
}

export class ScanControlError extends Error {
  readonly status = 409;
  readonly code = 'SCAN_CONTROL_CONFLICT';

  constructor(message: string) {
    super(message);
    this.name = 'ScanControlError';
  }
}

export class LocalScanOperation {
  readonly id = randomUUID();
  readonly startedAt = new Date().toISOString();
  state: ScanOperationState = 'queued';
  controllable = false;
  private sealed = false;

  constructor(readonly reason: string) {}

  get controls(): ScanControl[] {
    if (!this.controllable) {
      return [];
    }
    if (this.state === 'running') {
      return ['cancel'];
    }
    return [];
  }

  get isCancelling(): boolean {
    return this.state === 'cancelling';
  }

  get snapshot(): ScanOperationSnapshot {
    return {
      id: this.id,
      state: this.state,
      controls: this.controls
    };
  }

  control(action: ScanControl): void {
    if (action === 'cancel' && (this.state === 'cancelling' || this.state === 'cancelled')) {
      return;
    }
    if (!this.controls.includes(action)) {
      throw new ScanControlError('This scan operation no longer supports that action.');
    }
    this.state = 'cancelling';
  }

  /**
   * Process-shutdown override (Clue C2): requests cooperative cancellation at the next
   * safe checkpoint even for non-user-controllable scans (rebuild-thumbnails, rebuild,
   * work-scoped scans) so SIGTERM drains cleanly instead of stalling until hard timeout.
   */
  forceCancelForShutdown(): void {
    if (this.sealed) {
      return;
    }
    if (this.state === 'running' || this.state === 'queued') {
      this.state = 'cancelling';
    }
  }

  finish(state: 'completed' | 'cancelled' | 'failed'): void {
    this.state = state;
    this.controllable = false;
  }

  async checkpoint(): Promise<void> {
    if (this.state === 'cancelling') {
      throw new ScanCancelledError();
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.checkpoint();
    return task();
  }

  async sealControls(): Promise<void> {
    await this.checkpoint();
    this.sealed = true;
    this.controllable = false;
  }

  /**
   * Re-opens shutdown cancellation between independent stages (e.g. before advancing
   * to the next volume in a multi-volume scan) after the prior stage's atomic commit finishes.
   */
  unsealForNextStage(): void {
    this.sealed = false;
  }
}
