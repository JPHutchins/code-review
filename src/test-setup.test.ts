import { expect, it } from "vitest";

it("is followed by a turn of the event loop", ({ onTestFinished }) => {
  let eventLoopTurned = false;
  setImmediate(() => (eventLoopTurned = true));
  onTestFinished(() => {
    expect(eventLoopTurned).toBe(true);
  });
});
