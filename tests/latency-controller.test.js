import "./mocks/logger-mock.js";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { LatencyController } from "@/latency-controller";
import { StateManager } from "@/state-manager";
import { AudioConfig } from "@/audio/config";
import { IDX } from "@/shared/values";
import { createSharedBuffer } from "@/shared/shared-buffer";

const SLOTS = Object.values(IDX).reduce(
  (n, v) => n + (Array.isArray(v) ? v.length : 1),
  0,
);
const START_US = 1_000_000;
const SMP_PER_MS = 48; // 48 kHz

function createController(state, latency = 3000, extra = {}) {
  const ctrl = new LatencyController(
    "test",
    state,
    new AudioConfig(48000, 1, 1024),
    { isApplicable: () => false, bufferToKeep: 0 },
    { latency, tolerance: latency + 500, video: true, audio: false, ...extra },
  );
  ctrl.speedFn = () => {};
  return ctrl;
}

describe("LatencyController.setParams()", () => {
  let state;

  beforeEach(() => {
    state = new StateManager(createSharedBuffer(SLOTS * 4));
    state.setPlaybackStartTsUs(START_US);
    state.setVideoLatestTsUs(START_US + 5_000_000); // 5 s buffered
  });

  it("a latency decrease moves the position by the difference", () => {
    const ctrl = createController(state);
    ctrl.checkStateAndLoadCurrentTsUs();

    ctrl.setParams({ latency: 1000 });

    expect(state.getCurrentTsSmp()).toBe(2000 * SMP_PER_MS);
  });

  it("seek: false takes the new start level and does not move the position", () => {
    // 2 s buffered: below the start level of 3000 ms, above that of 1000 ms
    state.setVideoLatestTsUs(START_US + 2_000_000);
    const ctrl = createController(state);
    ctrl.checkStateAndLoadCurrentTsUs();
    expect(ctrl.isPending()).toBe(true);

    ctrl.setParams({ latency: 1000, seek: false });
    ctrl.checkStateAndLoadCurrentTsUs();

    expect(state.getCurrentTsSmp()).toBe(0);
    expect(ctrl.isPending()).toBe(false);
  });

  // The engine and the audio worklet each hold a controller on the same
  // state: a lowered latency must move the shared position once.
  it("two controllers on one state: the position moves once", () => {
    const main = createController(state);
    const worklet = createController(state);
    main.checkStateAndLoadCurrentTsUs();
    worklet.checkStateAndLoadCurrentTsUs();

    worklet.setParams({ latency: 1000, seek: true });
    main.setParams({ latency: 1000, seek: false });

    expect(state.getCurrentTsSmp()).toBe(2000 * SMP_PER_MS);
  });

  describe.each([
    ["seek: true", { seek: true }],
    ["seek: false", { seek: false }],
    ["no seek field", {}],
  ])("%s", (_name, flag) => {
    it("a latency increase moves nothing and raises the start level", () => {
      // the position is 1 s in, so a backward move would show; 2 s is
      // buffered ahead of it: enough to play at 1000 ms, not to start at 3000
      state.setVideoLatestTsUs(START_US + 3_000_000);
      state.incCurrentTsSmp(1000 * SMP_PER_MS);
      const ctrl = createController(state, 1000);
      ctrl.checkStateAndLoadCurrentTsUs();
      expect(ctrl.isPending()).toBe(false);

      ctrl.setParams({ latency: 3000, ...flag });
      ctrl.checkStateAndLoadCurrentTsUs();

      expect(state.getCurrentTsSmp()).toBe(1000 * SMP_PER_MS);
      expect(ctrl.isPending()).toBe(true);
    });

    it("a tolerance-only change is taken and moves nothing", () => {
      const ctrl = createController(state);
      ctrl.checkStateAndLoadCurrentTsUs();

      ctrl.setParams({ latencyTolerance: 4000, ...flag });

      expect(state.getCurrentTsSmp()).toBe(0);
      expect(ctrl._allowedLatencyDeltaMs).toBe(1000);
    });
  });
});

// One controller drives the clock, the other reads. The shared state names
// the driver: 0 is the main thread, any other value an audio worklet node.
describe("LatencyController as driver and as reader", () => {
  const NODE = 5;
  let state;
  const driver = () => createController(state); // the main thread's
  const reader = () => createController(state, 3000, { clockId: NODE });

  beforeEach(() => {
    state = new StateManager(createSharedBuffer(SLOTS * 4));
    state.setPlaybackStartTsUs(START_US);
    state.setVideoLatestTsUs(START_US + 4_000_000); // enough to play
  });

  it("a reader does not move the position", () => {
    const ctrl = reader();
    ctrl.checkStateAndLoadCurrentTsUs();
    ctrl.incCurrentAudioSamples(4800);
    ctrl.incCurrentVideoTime(1);
    ctrl.incCurrentVideoTime(1);

    expect(state.getCurrentTsSmp()).toBe(0);
  });

  it("a reader writes no metric slots", () => {
    state.setAvailableVideoMs(123);
    state.setMinBufferMs("short", 45);
    const ctrl = reader();
    ctrl.checkStateAndLoadCurrentTsUs();
    ctrl.incCurrentAudioSamples(4800);

    expect(state.getAvailableVideoMs()).toBe(123);
    expect(state.getMinBufferMs("short")).toBe(45);
  });

  it("a reader with audio writes no available-audio slot", () => {
    state.setAudioLatestTsUs(START_US + 3_500_000);
    state.setAvailableAudioMs(77);
    const ctrl = createController(state, 3000, { audio: true, clockId: NODE });
    ctrl.checkStateAndLoadCurrentTsUs();

    expect(state.getAvailableAudioMs()).toBe(77);
  });

  it("the driver writes the available slots", () => {
    state.setAudioLatestTsUs(START_US + 3_500_000);
    const ctrl = createController(state, 3000, { audio: true });
    ctrl.checkStateAndLoadCurrentTsUs();

    expect(state.getAvailableVideoMs()).toBe(4000);
    expect(state.getAvailableAudioMs()).toBe(3500);
  });

  it("a reader still computes availability for its own use", () => {
    const ctrl = reader();
    ctrl.checkStateAndLoadCurrentTsUs();

    expect(ctrl.availableMs("video")).toBe(4000);
  });

  it("a reader takes the waiting decision from the state", () => {
    const ctrl = reader();
    ctrl.checkStateAndLoadCurrentTsUs();
    expect(ctrl.isPending()).toBe(true); // the state says: waiting

    state.setWaitingForData(false);
    expect(ctrl.isPending()).toBe(false);
  });

  it("a reader does not publish a waiting decision", () => {
    const spy = vi.spyOn(state, "setWaitingForData");
    const ctrl = reader();
    ctrl.checkStateAndLoadCurrentTsUs();
    ctrl.incCurrentAudioSamples(4800);

    expect(spy).not.toHaveBeenCalled();
  });

  it("the driver publishes its decision, and only when it changes", () => {
    const spy = vi.spyOn(state, "setWaitingForData");
    state.setVideoLatestTsUs(START_US + 1_000_000); // below the start level
    const ctrl = driver();
    ctrl.checkStateAndLoadCurrentTsUs();
    ctrl.checkStateAndLoadCurrentTsUs();
    expect(state.isWaitingForData()).toBe(true);

    state.setVideoLatestTsUs(START_US + 4_000_000);
    ctrl.checkStateAndLoadCurrentTsUs();
    ctrl.checkStateAndLoadCurrentTsUs();
    expect(state.isWaitingForData()).toBe(false);
    expect(spy.mock.calls.map((c) => c[0])).toEqual([true, false]);
  });

  // The main thread drives from the render loop, which ticks through
  // incCurrentVideoTime(): the worklet that takes the clock later continues
  // the decision published there.
  it("the render-loop tick publishes the decision too", () => {
    const ctrl = driver();
    ctrl.incCurrentVideoTime(1);

    expect(state.isWaitingForData()).toBe(false);
  });

  it("taking the clock while playing does not wait for the start level again", () => {
    // 1 s buffered: fine to keep playing, but below the start level (2940 ms)
    state.setVideoLatestTsUs(START_US + 1_000_000);
    state.setWaitingForData(false);
    const ctrl = reader();
    ctrl.checkStateAndLoadCurrentTsUs();

    state.setClockDriver(NODE);
    ctrl.checkStateAndLoadCurrentTsUs();

    expect(ctrl.isPending()).toBe(false);
    ctrl.incCurrentAudioSamples(4800);
    expect(state.getCurrentTsSmp()).toBe(4800);
    expect(state.isWaitingForData()).toBe(false);
  });

  it("taking the clock while waiting keeps waiting for the start level", () => {
    state.setVideoLatestTsUs(START_US + 1_000_000);
    const ctrl = reader();

    state.setClockDriver(NODE);
    ctrl.checkStateAndLoadCurrentTsUs();

    expect(ctrl.isPending()).toBe(true);
    ctrl.incCurrentAudioSamples(4800);
    expect(state.getCurrentTsSmp()).toBe(0);
  });

  // A replay: the controller played before, so its start level was cleared.
  it("after a reset the driver waits for the start level again", () => {
    const ctrl = driver();
    ctrl.checkStateAndLoadCurrentTsUs();
    ctrl.incCurrentAudioSamples(4800);
    expect(state.isWaitingForData()).toBe(false);

    ctrl.reset();
    state.resetCurrentTsSmp();
    state.setWaitingForData(true);
    state.setVideoLatestTsUs(START_US + 500_000); // far below the start level
    ctrl.checkStateAndLoadCurrentTsUs();

    expect(ctrl.isPending()).toBe(true);
    expect(state.isWaitingForData()).toBe(true);
    ctrl.incCurrentAudioSamples(4800);
    expect(state.getCurrentTsSmp()).toBe(0);
  });

  it("a controller that gave the clock away stops moving it", () => {
    const ctrl = driver();
    ctrl.checkStateAndLoadCurrentTsUs();
    ctrl.incCurrentAudioSamples(4800);

    state.setClockDriver(NODE);
    ctrl.incCurrentAudioSamples(4800);

    expect(state.getCurrentTsSmp()).toBe(4800);
  });

  it("a seek is dropped when the controller is no longer the driver", () => {
    const ctrl = driver();
    ctrl.checkStateAndLoadCurrentTsUs();

    state.setClockDriver(NODE);
    ctrl.setParams({ latency: 1000, seek: true });

    expect(state.getCurrentTsSmp()).toBe(0);
  });

  it("two controllers, one driver: only the driver's samples are counted", () => {
    const main = driver();
    const worklet = reader();
    for (const c of [main, worklet]) c.checkStateAndLoadCurrentTsUs();

    main.incCurrentAudioSamples(480);
    worklet.incCurrentAudioSamples(480);

    expect(state.getCurrentTsSmp()).toBe(480);
  });

  it("time from before the take is not added to the position", () => {
    let now = 1000;
    state.setVideoLatestTsUs(START_US + 3_200_000);
    state.setWaitingForData(false);
    state.setClockDriver(NODE); // someone else drives
    const ctrl = driver();
    ctrl._getCurTimeMs = () => now;
    ctrl.incCurrentVideoTime(1);

    now += 5000;
    state.setClockDriver(0);
    ctrl.incCurrentVideoTime(1); // the take: sets the time base only
    expect(state.getCurrentTsSmp()).toBe(0);

    now += 20;
    ctrl.incCurrentVideoTime(1);
    expect(state.getCurrentTsSmp()).toBe(20 * SMP_PER_MS);
  });

  it("a controller that drove, gave the clock away and took it back counts no time in between", () => {
    let now = 1000;
    state.setWaitingForData(false);
    const ctrl = driver();
    ctrl._getCurTimeMs = () => now;
    ctrl.incCurrentVideoTime(1); // the take
    now += 20;
    ctrl.incCurrentVideoTime(1);
    expect(state.getCurrentTsSmp()).toBe(20 * SMP_PER_MS);

    state.setClockDriver(NODE);
    now += 5000;
    ctrl.incCurrentVideoTime(1);
    state.setClockDriver(0);
    now += 5000;
    ctrl.incCurrentVideoTime(1); // the take
    expect(state.getCurrentTsSmp()).toBe(20 * SMP_PER_MS);

    now += 20;
    ctrl.incCurrentVideoTime(1);
    expect(state.getCurrentTsSmp()).toBe(40 * SMP_PER_MS);
  });

  it("a controller that takes the clock back starts with an empty buffer history", () => {
    let now = 1000;
    state.setWaitingForData(false);
    state.setVideoLatestTsUs(START_US + 3_100_000);
    const ctrl = driver();
    ctrl._getCurTimeMs = () => now;
    for (let i = 0; i < 3; i++) {
      ctrl.incCurrentVideoTime(1); // buffer levels near 3.1 s
      now += 20;
    }

    state.setClockDriver(NODE);
    ctrl.incCurrentVideoTime(1);
    state.setVideoLatestTsUs(START_US + 8_000_000);
    state.setClockDriver(0);
    for (let i = 0; i < 2; i++) {
      now += 20;
      ctrl.incCurrentVideoTime(1); // the take, then the first steering
    }

    // the minimum over the short window holds no level from before the take
    expect(state.getMinBufferMs("short")).toBeGreaterThan(7000);
  });

  // The controller that takes a playing clock must steer: here the buffer
  // is 4 s over the target, which the start-up seek removes.
  it("a controller that takes a playing clock steers the latency", () => {
    let now = 1000;
    let latestUs = START_US + 7_000_000;
    state.setVideoLatestTsUs(latestUs);
    state.setWaitingForData(false);
    const ctrl = reader();
    ctrl._getCurTimeMs = () => now;
    ctrl.checkStateAndLoadCurrentTsUs(); // reads only

    state.setClockDriver(NODE);
    let played = 0;
    for (let i = 0; i < 100; i++) {
      now += 10;
      latestUs += 10_000;
      state.setVideoLatestTsUs(latestUs);
      ctrl.checkStateAndLoadCurrentTsUs();
      ctrl.incCurrentAudioSamples(480);
      played += 480;
    }

    const seekedMs = (state.getCurrentTsSmp() - played) / SMP_PER_MS;
    expect(seekedMs).toBeGreaterThan(3000);
    expect(seekedMs).toBeLessThan(4100);
  });

  // What the controller published before it gave the clock away says
  // nothing about the slot now: the decision is published again.
  it("a controller that takes the clock back publishes its decision again", () => {
    state.setVideoLatestTsUs(START_US + 20_000); // an empty buffer
    const ctrl = driver();
    ctrl.checkStateAndLoadCurrentTsUs();
    expect(state.isWaitingForData()).toBe(true);

    state.setClockDriver(NODE);
    state.setWaitingForData(false); // the other driver played
    ctrl.checkStateAndLoadCurrentTsUs();
    state.setClockDriver(0);
    ctrl.checkStateAndLoadCurrentTsUs();

    expect(ctrl.isPending()).toBe(true);
    expect(state.isWaitingForData()).toBe(true);
  });

  it("a taken clock starts at rate 1", () => {
    state.setCurrentSpeed(1.1);
    const speeds = [];
    const ctrl = reader();
    ctrl.speedFn = (rate) => speeds.push(rate);
    ctrl.checkStateAndLoadCurrentTsUs();
    expect(speeds).toEqual([]);

    state.setClockDriver(NODE);
    ctrl.checkStateAndLoadCurrentTsUs();

    expect(speeds[0]).toBe(1);
    expect(state.getCurrentSpeed()).toBe(10_000);
  });
});
