import { describe, expect, it, vi } from "vitest";

import { Event, Messenger } from "./messenger.js";

describe("Messenger", () => {
  it("delivers an event only to the listeners of the bus it is emitted on", () => {
    const first = new Messenger();
    const second = new Messenger();
    const listener = vi.fn();
    first.listen({}, Event.JobCompleted, listener);

    second.emit(Event.JobCompleted, "some-code");
    expect(listener).not.toHaveBeenCalled();

    first.emit(Event.JobCompleted, "some-code");
    expect(listener).toHaveBeenCalledExactlyOnceWith("some-code");
  });

  it("keeps the subscriptions of one chatter separate on each bus", () => {
    const first = new Messenger();
    const second = new Messenger();
    const chatter = {};
    const onFirst = vi.fn();
    const onSecond = vi.fn();
    first.listen(chatter, Event.JobCompleted, onFirst);
    second.listen(chatter, Event.JobCompleted, onSecond);

    first.stopListening(chatter);
    first.emit(Event.JobCompleted, "some-code");
    second.emit(Event.JobCompleted, "some-code");

    expect(onFirst).not.toHaveBeenCalled();
    expect(onSecond).toHaveBeenCalledTimes(1);
  });
});
