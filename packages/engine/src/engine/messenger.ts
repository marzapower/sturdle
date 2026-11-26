import EventEmitter from "node:events";

import { Logger } from "../logger.js";

type OnParams = Parameters<typeof EventEmitter.prototype.on>;

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Chatter {}

export enum Event {
  JobCompleted = "job:completed",
  JobFailed = "job:failed",
  JobSuspended = "job:suspended",
  GracefullyShutdown = "gracefully-shutdown",
  WorkerReady = "worker:ready",
  WorkerJobCompleted = "worker:job-completed",
  WorkerJobFailed = "worker:job-failed",
  WorkerJobSuspended = "worker:job-suspended",
  StoppableStopping = "stoppable:stopping",
  StoppableStopped = "stoppable:stopped",
}

const log = Logger.ns("Sturdle").tagged("Messenger");

/** The event bus of one engine: its components talk to each other, never to another engine's. */
export class Messenger extends EventEmitter {
  private chattersMapping = new Map<Chatter, Map<Event, OnParams[1]>>();

  constructor() {
    super();
    this.setMaxListeners(1000);
  }

  listen(chatter: Chatter, event: Event, listener: OnParams[1]) {
    let chatterMapping = this.chattersMapping.get(chatter);
    if (!chatterMapping) {
      chatterMapping = new Map<Event, OnParams[1]>();
      this.chattersMapping.set(chatter, chatterMapping);
    }

    const listeners = chatterMapping.get(event);
    if (!listeners) {
      chatterMapping.set(event, listener);
    } else {
      log.error(
        "Listener already exists for",
        event,
        "on",
        chatter.constructor.name,
        "- cannot re-subscribe",
      );
      return;
    }

    this.on(event, listener);
  }

  unlisten(chatter: Chatter, event: Event) {
    const chatterMapping = this.chattersMapping.get(chatter);
    if (chatterMapping) {
      const listener = chatterMapping.get(event);
      if (listener) {
        this.off(event, listener);
      }
      chatterMapping.delete(event);
    }
  }

  stopListening(chatter: Chatter) {
    const chatterMapping = this.chattersMapping.get(chatter);
    if (chatterMapping) {
      for (const event of chatterMapping.keys()) {
        this.unlisten(chatter, event);
      }
      this.chattersMapping.delete(chatter);
    }
  }

  override emit(event: Event, ...args: unknown[]): boolean {
    return super.emit(event, ...args);
  }
}
