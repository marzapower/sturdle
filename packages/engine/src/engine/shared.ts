import { Logger } from "../logger.js";

import type { Chatter, Messenger } from "./messenger.js";
import { Event } from "./messenger.js";

/**
 * How long a shutdown waits for something under way before it goes on without it: a job in flight
 * (each worker), a start or a pass, and the disconnection of the database (the engine).
 */
export const SHUTDOWN_WAIT_MS = 10_000;

/**
 * Resolves true as soon as `work` has settled, however it did, or false once `ms` have passed
 * first. Never rejects: whoever cares how `work` ended awaits it.
 */
export async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const settled = work.then(
    () => true,
    () => true,
  );
  try {
    return await Promise.race([settled, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export abstract class Loggable {
  logger: Logger;
  private loggerCode: string;

  private static getClassName(instance: Loggable): string {
    return `${instance.constructor.name} (${instance.loggerCode})`;
  }

  private static createClassLogger(instance: Loggable): Logger {
    const className = Loggable.getClassName(instance);
    return Logger.ns("Sturdle").tagged(className);
  }

  constructor() {
    this.loggerCode = Math.random().toString(36).substring(2, 6);
    this.logger = Loggable.createClassLogger(this);
  }
}

export abstract class Stoppable extends Loggable implements Chatter {
  protected shuttingDown = false;
  protected stopped = false;
  protected running = false;
  protected cycleInterval: NodeJS.Timeout | null = null;
  protected cycleIntervalMs = 100;

  protected stoppablesToWaitFor: Set<Stoppable> = new Set<Stoppable>();
  protected readonly messenger: Messenger;

  constructor(messenger: Messenger) {
    super();
    this.messenger = messenger;
    this.messenger.listen(this, Event.GracefullyShutdown, () => void this.stop());
    this.messenger.listen(this, Event.StoppableStopped, (stoppable: Stoppable) => {
      if (this == stoppable) {
        return;
      }

      if (this.stoppablesToWaitFor.has(stoppable)) {
        this.stoppablesToWaitFor.delete(stoppable);
      }
    });
  }

  get halted() {
    return this.shuttingDown || this.stopped;
  }

  async stop() {
    this.logger.info("Stopping", this.constructor.name);

    if (this.halted) {
      return;
    }

    if (this.stoppablesToWaitFor.size > 0) {
      while (this.stoppablesToWaitFor.size > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 100);
        });
      }
    }

    this.messenger.stopListening(this);

    // Clear any running cycle interval
    this.clearCycle();

    this.shuttingDown = true;
    this.messenger.emit(Event.StoppableStopping, this);
    await this.shutdown();
    this.stopped = true;

    this.messenger.emit(Event.StoppableStopped, this);
  }

  async startCycle() {
    if (this.running || this.halted) {
      return;
    }

    this.running = true;
    await this.runCycle();

    this.clearCycle();

    this.running = false;
    if (!this.keepsCycling()) {
      return;
    }
    this.cycleInterval = setTimeout(() => {
      void this.startCycle();
    }, this.nextCycleDelayMs());
  }

  /** Disarms the timer of the next cycle, if one is armed. */
  protected clearCycle(): void {
    if (this.cycleInterval) {
      clearTimeout(this.cycleInterval);
      this.cycleInterval = null;
    }
  }

  /** Whether another cycle is to follow, asked after each one. Override to end the loop. */
  protected keepsCycling(): boolean {
    return true;
  }

  /** The pause before the next cycle, asked after each one. Override to vary it. */
  protected nextCycleDelayMs(): number {
    return this.cycleIntervalMs;
  }

  waitForStoppable(stoppable: Stoppable) {
    this.stoppablesToWaitFor.add(stoppable);
  }

  abstract shutdown(): Promise<void>;

  abstract start(): Promise<void>;

  abstract runCycle(): Promise<void>;
}

export interface QueueConfig {
  name: string;
  concurrency: number;
  priority: number; // Computed automatically from declaration order
}

export const defaultQueues: QueueConfig[] = [
  // { name: "critical", concurrency: 1, priority: 100 }, // Highest priority, 1 task at a time
  // { name: "email", concurrency: 2, priority: 90 }, // High priority, 2 concurrent tasks
  { name: "default", concurrency: 3, priority: 50 }, // Normal priority, 3 concurrent tasks
  // { name: "bulk", concurrency: 5, priority: 10 }, // Low priority, 5 concurrent tasks
] as const;
