/**
 * Drives {@link DomainService.tick} once a minute on a clock that tests can control. Ticks never overlap (the next one is armed
 * when the previous finished), a failing tick is reported and the loop continues, and `stop` waits for the tick in flight. At
 * start it lists the provider's hostnames once and reports the ones no row accounts for; it never deletes anything.
 */
import type { Clock } from "@manyforge/hosting";
import type { DomainService } from "./service";

export const TICK_INTERVAL_MS = 60_000;

export type DomainReconcilerOptions = {
  readonly service: Pick<DomainService, "tick" | "orphans">;
  readonly clock: Clock;
  readonly intervalMs?: number;
  readonly onError?: (error: unknown) => void;
  /** Hostnames at the provider that the database does not know (startup report). */
  readonly onOrphans?: (orphans: readonly { readonly id: string; readonly hostname: string }[]) => void;
};

export class DomainReconciler {
  readonly #service: Pick<DomainService, "tick" | "orphans">;
  readonly #clock: Clock;
  readonly #intervalMs: number;
  readonly #onError: (error: unknown) => void;
  readonly #onOrphans: NonNullable<DomainReconcilerOptions["onOrphans"]>;
  #cancel: (() => void) | undefined;
  #running: Promise<void> = Promise.resolve();
  #stopped = true;

  constructor(options: DomainReconcilerOptions) {
    this.#service = options.service;
    this.#clock = options.clock;
    this.#intervalMs = options.intervalMs ?? TICK_INTERVAL_MS;
    this.#onError = options.onError ?? (() => undefined);
    this.#onOrphans = options.onOrphans ?? (() => undefined);
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#running = this.#startup();
  }

  async #startup(): Promise<void> {
    try {
      const orphans = await this.#service.orphans();
      if (orphans.length > 0) this.#onOrphans(orphans);
    } catch (error) {
      this.#onError(error);
    }
    this.#arm();
  }

  #arm(): void {
    if (this.#stopped) return;
    this.#cancel = this.#clock.timer(this.#intervalMs, () => {
      this.#cancel = undefined;
      this.#running = this.#run();
    });
  }

  async #run(): Promise<void> {
    try {
      await this.#service.tick();
    } catch (error) {
      this.#onError(error);
    }
    this.#arm();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = undefined;
    await this.#running;
  }
}
