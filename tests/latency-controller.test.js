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

  it("a latency decrease smaller than one frame still moves the position by the difference", () => {
    const ctrl = createController(state);
    ctrl.checkStateAndLoadCurrentTsUs();

    ctrl.setParams({ latency: 2980 });

    expect(state.getCurrentTsSmp()).toBe(20 * SMP_PER_MS);
  });

  it("a second latency decrease right after the first moves the position too", () => {
    const ctrl = createController(state);
    ctrl.checkStateAndLoadCurrentTsUs();

    ctrl.setParams({ latency: 1000 });
    ctrl.setParams({ latency: 300 });

    expect(state.getCurrentTsSmp()).toBe(2700 * SMP_PER_MS);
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
    state.setWaitingForData(false);
    const spy = vi.spyOn(state, "setWaitingForData");
    state.setVideoLatestTsUs(START_US + 20_000); // an underrun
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

    // shorter than a gap (a gap resyncs: see "after a gap" below)
    now += 800;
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

    // shorter than a gap (a gap resyncs: see "after a gap" below)
    state.setClockDriver(NODE);
    now += 800;
    ctrl.incCurrentVideoTime(1);
    state.setClockDriver(0);
    now += 800;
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

  // The engine takes the clock from a worklet whose context stopped, and
  // gives it back when the context runs again: the worklet must continue
  // from the position the main thread reached, not wait for the start level.
  it("a worklet that drives again after the main thread drove continues from its position", () => {
    let now = 1000;
    // 1 s buffered: fine to keep playing, below the start level (2940 ms)
    state.setVideoLatestTsUs(START_US + 1_000_000);
    state.setWaitingForData(false);
    const worklet = reader();
    const main = driver();
    main._getCurTimeMs = () => now;
    state.setClockDriver(NODE);
    worklet.checkStateAndLoadCurrentTsUs();
    worklet.incCurrentAudioSamples(4800);
    expect(state.getCurrentTsSmp()).toBe(4800);

    // the context stops: the worklet does not tick, the main thread drives
    state.setClockDriver(0);
    main.incCurrentVideoTime(1); // the take: sets the time base only
    now += 20;
    main.incCurrentVideoTime(1);
    const mainPosition = state.getCurrentTsSmp();
    expect(mainPosition).toBe(4800 + 20 * SMP_PER_MS);

    // the context runs again: the worklet drives
    state.setClockDriver(NODE);
    worklet.checkStateAndLoadCurrentTsUs();

    expect(worklet.isPending()).toBe(false);
    expect(state.isWaitingForData()).toBe(false);
    expect(worklet.getCurrentTsUs()).toBe(
      START_US + (mainPosition * 1000) / SMP_PER_MS,
    );
    worklet.incCurrentAudioSamples(4800);
    expect(state.getCurrentTsSmp()).toBe(mainPosition + 4800);
  });
});

// The render loop that ticks the main thread's controller stops in a hidden
// tab. After a gap of more than a second the controller does not add the
// elapsed time: it moves the position to the newest data minus the latency.
describe("LatencyController after a gap", () => {
  const NODE = 5;
  const LATENCY_MS = 3000;
  let state;
  let now;

  const create = (extra = {}) => {
    const ctrl = createController(state, LATENCY_MS, extra);
    ctrl._getCurTimeMs = () => now;
    return ctrl;
  };
  const fakePort = () => ({
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    postMessage: vi.fn(),
  });
  const syncCtrl = () => {
    const ctrl = create({ syncBuffer: 1000, port: fakePort() });
    // sync steering itself is not under test here
    ctrl._syncModePolicy.computeAdjustment = () => 0;
    return ctrl;
  };
  const positionMs = () => state.getCurrentTsSmp() / SMP_PER_MS;
  const setAvailableMs = (ms) => state.setVideoLatestTsUs(START_US + ms * 1000);

  beforeEach(() => {
    now = 1000;
    state = new StateManager(createSharedBuffer(SLOTS * 4));
    state.setPlaybackStartTsUs(START_US);
    state.setWaitingForData(false);
  });

  it("a short gap adds the elapsed time", () => {
    setAvailableMs(4000);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // the take
    now += 500;
    ctrl.incCurrentVideoTime(1);

    expect(positionMs()).toBe(500);
  });

  it("a long gap moves the position to the newest data minus the latency", () => {
    setAvailableMs(7000);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // the take
    now += 5000;
    ctrl.incCurrentVideoTime(1);

    expect(positionMs()).toBe(4000);
    expect(ctrl.availableMs("video")).toBe(LATENCY_MS);
  });

  it("a long gap with no more data than the latency does not move the position", () => {
    setAvailableMs(2500);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // the take
    now += 5000;
    ctrl.incCurrentVideoTime(1);

    expect(positionMs()).toBe(0);
  });

  it("a controller that takes the clock after a gap resyncs on its first tick", () => {
    setAvailableMs(7000);
    state.setClockDriver(NODE);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // reads only

    now += 5000; // nothing ticks, the main thread becomes the driver
    state.setClockDriver(0);
    ctrl.incCurrentVideoTime(1);
    expect(positionMs()).toBe(4000);

    now += 20;
    ctrl.incCurrentVideoTime(1);
    expect(positionMs()).toBe(4020);
  });

  it("paused time is not a gap", () => {
    setAvailableMs(7000);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // the take
    now += 20;
    ctrl.incCurrentVideoTime(1);

    ctrl.pause();
    now += 5000;
    ctrl.start();
    now += 20;
    ctrl.incCurrentVideoTime(1);

    expect(positionMs()).toBe(40);
  });

  it("the first tick after a reset is not a gap", () => {
    setAvailableMs(7000);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // the take
    now += 20;
    ctrl.incCurrentVideoTime(1);

    ctrl.reset();
    state.resetCurrentTsSmp();
    now += 5000;
    ctrl.incCurrentVideoTime(1);
    expect(positionMs()).toBe(0);

    now += 20;
    ctrl.incCurrentVideoTime(1);
    expect(positionMs()).toBe(20);
  });

  it("a gap while waiting for data moves nothing", () => {
    setAvailableMs(1000); // below the start level
    state.setWaitingForData(true);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // the take
    now += 5000;
    ctrl.incCurrentVideoTime(1);

    expect(state.isWaitingForData()).toBe(true);
    expect(positionMs()).toBe(0);
  });

  it("data that arrives during a gap ends the wait first, then the gap is resynced", () => {
    setAvailableMs(1000); // below the start level
    state.setWaitingForData(true);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // the take
    now += 5000;
    setAvailableMs(7000);
    ctrl.incCurrentVideoTime(1);

    expect(state.isWaitingForData()).toBe(false);
    expect(positionMs()).toBe(4000);
  });

  it("with no tracks releaseClock() resyncs nothing", () => {
    setAvailableMs(7000);
    const ctrl = create({ video: false });

    expect(ctrl.releaseClock()).toBe(false);
    expect(positionMs()).toBe(0);
  });

  it("after a resync the steering does not seek again within the seek interval", () => {
    let latestMs = 7000;
    setAvailableMs(latestMs);
    const ctrl = create({ adjustMethod: "seek" });
    ctrl.incCurrentVideoTime(1); // the take
    now += 5000;
    ctrl.incCurrentVideoTime(1); // the resync
    expect(positionMs()).toBe(4000);
    const resyncAt = now;

    // 2 s more than the latency arrives: the steering wants to seek
    latestMs += 2000;
    while (now - resyncAt < 2900) {
      now += 20;
      latestMs += 20;
      setAvailableMs(latestMs);
      ctrl.incCurrentVideoTime(1);
    }
    expect(positionMs()).toBe(4000 + (now - resyncAt));

    while (now - resyncAt < 3500) {
      now += 20;
      latestMs += 20;
      setAvailableMs(latestMs);
      ctrl.incCurrentVideoTime(1);
    }
    expect(positionMs()).toBeGreaterThan(4000 + (now - resyncAt));
  });

  it("in sync mode a long gap adds the elapsed time when the data covers it", () => {
    setAvailableMs(7000);
    const ctrl = syncCtrl();
    ctrl.incCurrentVideoTime(1); // the take
    now += 5000;
    ctrl.incCurrentVideoTime(1);

    expect(positionMs()).toBe(5000);
  });

  it("in sync mode a long gap never moves the position past the newest data", () => {
    setAvailableMs(4000); // the stream stalled during the gap
    const ctrl = syncCtrl();
    ctrl.incCurrentVideoTime(1); // the take
    now += 10_000;
    ctrl.incCurrentVideoTime(1);

    expect(positionMs()).toBe(4000);
    expect(ctrl.availableMs("video")).toBe(0);

    now += 20;
    ctrl.incCurrentVideoTime(1); // out of data: playback waits
    expect(state.isWaitingForData()).toBe(true);
    expect(positionMs()).toBe(4000);
  });

  it.each([
    ["in sync mode", () => syncCtrl()],
    ["without sync mode", () => create()],
  ])("%s a step shorter than a gap stops at the newest data too", (_, make) => {
    setAvailableMs(600);
    const ctrl = make();
    ctrl.incCurrentVideoTime(1); // the take
    now += 1000;
    ctrl.incCurrentVideoTime(1);

    expect(positionMs()).toBe(600);
    expect(ctrl.availableMs("video")).toBe(0);
  });

  it.each([
    ["in sync mode", () => syncCtrl()],
    ["without sync mode", () => create()],
  ])("%s a step that the data covers is added whole", (_, make) => {
    setAvailableMs(600);
    const ctrl = make();
    ctrl.incCurrentVideoTime(1); // the take
    now += 500;
    ctrl.incCurrentVideoTime(1);

    expect(positionMs()).toBe(500);
  });

  // The main thread also drives with audio, while the context is blocked.
  it("with audio a step stops at the newest audio data when video has more", () => {
    setAvailableMs(4000);
    state.setAudioLatestTsUs(START_US + 600_000);
    const ctrl = create({ audio: true });
    ctrl.incCurrentVideoTime(1); // the take
    now += 1000;
    ctrl.incCurrentVideoTime(1);

    expect(positionMs()).toBe(600);
    expect(ctrl.availableMs("audio")).toBe(0);
  });

  it("a step at another rate stops at the newest data too", () => {
    setAvailableMs(600);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1.25); // the take

    now += 900; // 1125 ms of stream time at this rate
    ctrl.incCurrentVideoTime(1.25);

    expect(positionMs()).toBe(600);
  });

  describe("start-up steering after a stalled tick", () => {
    // Latency 300 ms: the start-up seek fires when the buffer is more than
    // 300 ms above it. The meter's newest sample is taken before the step.
    const lowLatency = (extra) => {
      const ctrl = createController(state, 300, extra);
      ctrl._getCurTimeMs = () => now;
      return ctrl;
    };

    it("does not seek past the newest data when the step used the buffer up", () => {
      setAvailableMs(900);
      const ctrl = lowLatency();
      ctrl.incCurrentVideoTime(1); // the take
      now += 20;
      ctrl.incCurrentVideoTime(1); // the steering starts to wait for a seek
      now += 950; // a stalled tick, shorter than a gap
      ctrl.incCurrentVideoTime(1);

      expect(positionMs()).toBe(900);
    });

    it("still steers by the lowest recent level when that is below what is buffered now", () => {
      setAvailableMs(400);
      const ctrl = lowLatency();
      ctrl.incCurrentVideoTime(1); // the take
      now += 20;
      ctrl.incCurrentVideoTime(1);
      setAvailableMs(2000); // a burst of data
      now += 120;
      ctrl.incCurrentVideoTime(1);
      now += 120;
      ctrl.incCurrentVideoTime(1);

      // the level was 400 ms a moment ago: no seek on one burst
      expect(positionMs()).toBe(260);
    });

    it("seeks by what is left above the latency after the step", () => {
      setAvailableMs(2000);
      const ctrl = lowLatency();
      ctrl.incCurrentVideoTime(1); // the take
      now += 20;
      ctrl.incCurrentVideoTime(1);
      now += 500;
      ctrl.incCurrentVideoTime(1);

      // 520 by the steps, then 1180 by the seek: 300 ms stay buffered
      expect(positionMs()).toBe(1700);
      expect(ctrl.availableMs("video")).toBe(300);
    });

    it("with audio seeks by what is left of the audio above the latency after the step", () => {
      setAvailableMs(5000);
      state.setAudioLatestTsUs(START_US + 2_000_000);
      const ctrl = lowLatency({ audio: true });
      ctrl.incCurrentVideoTime(1); // the take
      now += 20;
      ctrl.incCurrentVideoTime(1);
      now += 500;
      ctrl.incCurrentVideoTime(1);

      // 520 by the steps, then 1180 by the seek: 300 ms of audio stay buffered
      expect(positionMs()).toBe(1700);
      expect(ctrl.availableMs("audio")).toBe(300);
    });

    it("during the warm-up steers by the short window, which has forgotten an older low level", () => {
      setAvailableMs(400);
      const ctrl = lowLatency();
      ctrl.incCurrentVideoTime(1); // the take, 400 ms buffered
      for (let i = 0; i < 5; i++) {
        now += 100;
        setAvailableMs(positionMs() + 2000); // a burst
        ctrl.incCurrentVideoTime(1);
      }

      // 500 by the steps, then 1600 by the start-up seek: 300 ms stay buffered
      expect(positionMs()).toBe(2100);
      expect(ctrl.availableMs("video")).toBe(300);
    });

    it("after the warm-up a seek on a stalled tick stops at the latency too", () => {
      const ctrl = lowLatency({ adjustMethod: "seek" });
      // render-loop callbacks 100 ms apart with the newest data aheadMs ahead
      const play = (ticks, aheadMs) => {
        for (let i = 0; i < ticks; i++) {
          setAvailableMs(positionMs() + aheadMs);
          ctrl.incCurrentVideoTime(1);
          now += 100;
        }
      };
      play(36, 300); // the warm-up: the latency is kept
      play(16, 2000); // a burst: the long window fills with 2000 ms
      expect(positionMs()).toBe(5100); // no seek yet
      now += 850; // a stalled tick, no new data
      ctrl.incCurrentVideoTime(1);

      // 1900 ms were buffered: a step of 950 ms leaves 950, the seek keeps 300
      expect(ctrl.availableMs("video")).toBe(300);
      expect(positionMs()).toBe(5100 + 950 + 650);
    });
  });

  it("a node's controller adds the elapsed time after a long gap and never resyncs", () => {
    setAvailableMs(7000);
    state.setClockDriver(NODE);
    const ctrl = create({ clockId: NODE });
    ctrl.incCurrentVideoTime(1); // the take
    now += 5000;
    ctrl.incCurrentVideoTime(1);
    expect(positionMs()).toBe(5000);

    now += 5000;
    setAvailableMs(15000); // more than the latency ahead of the position
    expect(ctrl.releaseClock()).toBe(false);
    expect(positionMs()).toBe(5000);
  });

  it("reader ticks through checkStateAndLoadCurrentTsUs() are ticks", () => {
    setAvailableMs(7000);
    state.setClockDriver(NODE);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // reads only, but it ticks
    for (let i = 0; i < 250; i++) {
      now += 20;
      ctrl.checkStateAndLoadCurrentTsUs(); // the render loop while a node drives
    }
    state.setClockDriver(0);
    ctrl.incCurrentVideoTime(1); // the take: the last tick is fresh, no gap
    expect(positionMs()).toBe(0);

    now += 20;
    ctrl.incCurrentVideoTime(1);
    expect(positionMs()).toBe(20);
  });

  it("exactly 1000 ms without a tick adds the time; 1001 ms resyncs", () => {
    setAvailableMs(7000);
    const ctrl = create();
    ctrl.incCurrentVideoTime(1); // the take
    now += 1000;
    ctrl.incCurrentVideoTime(1);
    expect(positionMs()).toBe(1000);

    now += 1001;
    ctrl.incCurrentVideoTime(1);
    expect(positionMs()).toBe(4000);
  });

  it("pause and start before the first tick is not a gap", () => {
    setAvailableMs(7000);
    const ctrl = create();
    ctrl.pause();
    now += 5000;
    ctrl.start();
    now += 5000;
    ctrl.incCurrentVideoTime(1); // the take
    expect(positionMs()).toBe(0);

    now += 20;
    ctrl.incCurrentVideoTime(1);
    expect(positionMs()).toBe(20);
  });

  describe("releaseClock()", () => {
    it("moves to the newest data minus the latency when never ticked and playing", () => {
      setAvailableMs(7000);
      const ctrl = create();

      expect(ctrl.releaseClock()).toBe(true);
      expect(positionMs()).toBe(4000);
    });

    it("moves to the newest data minus the latency after a long gap", () => {
      setAvailableMs(7000);
      const ctrl = create();
      ctrl.incCurrentVideoTime(1); // the take
      now += 5000;

      expect(ctrl.releaseClock()).toBe(true);
      expect(positionMs()).toBe(4000);

      // the next tick as driver is a take: no time from before is added
      now += 20;
      ctrl.incCurrentVideoTime(1);
      expect(positionMs()).toBe(4000);
      now += 20;
      ctrl.incCurrentVideoTime(1);
      expect(positionMs()).toBe(4020);
    });

    it("moves nothing when the last tick is fresh", () => {
      setAvailableMs(7000);
      const ctrl = create();
      ctrl.incCurrentVideoTime(1); // the take
      now += 500;

      expect(ctrl.releaseClock()).toBe(false);
      expect(positionMs()).toBe(0);
    });

    it("moves nothing, and does not hold back a seek, with exactly the latency available", () => {
      setAvailableMs(3000);
      const ctrl = create();

      expect(ctrl.releaseClock()).toBe(false);
      expect(positionMs()).toBe(0);
      expect(ctrl._lastSeekTime).toBeLessThan(0);
    });

    it("moves nothing when stale with no more data than the latency", () => {
      setAvailableMs(2500);
      const ctrl = create();

      expect(ctrl.releaseClock()).toBe(false);
      expect(positionMs()).toBe(0);
    });

    it("moves nothing while the published state is waiting for data", () => {
      setAvailableMs(7000);
      state.setWaitingForData(true);
      const ctrl = create();

      expect(ctrl.releaseClock()).toBe(false);
      expect(positionMs()).toBe(0);
    });

    it("moves nothing when the controller is not the driver", () => {
      setAvailableMs(7000);
      state.setClockDriver(NODE);
      const ctrl = create();

      expect(ctrl.releaseClock()).toBe(false);
      expect(positionMs()).toBe(0);
    });

    it("moves nothing in sync mode", () => {
      setAvailableMs(7000);
      const ctrl = syncCtrl();

      expect(ctrl.releaseClock()).toBe(false);
      expect(positionMs()).toBe(0);
    });

    it("resyncs a stale position when a pause has ended earlier", () => {
      setAvailableMs(7000);
      const ctrl = create();
      ctrl.incCurrentVideoTime(1); // the take
      ctrl.pause();
      now += 100;
      ctrl.start();
      now += 5000; // no tick: a hidden tab

      expect(ctrl.releaseClock()).toBe(true);
      expect(positionMs()).toBe(4000);
    });

    it("moves nothing while paused, and the pause does not become a gap", () => {
      setAvailableMs(7000);
      const ctrl = create();
      ctrl.incCurrentVideoTime(1);
      now += 20;
      ctrl.incCurrentVideoTime(1);
      const before = positionMs();

      ctrl.pause();
      now += 5000;
      expect(ctrl.releaseClock()).toBe(false);
      expect(positionMs()).toBe(before);

      ctrl.start();
      now += 20;
      ctrl.incCurrentVideoTime(1); // a take: nothing is added
      expect(positionMs()).toBe(before);
      now += 20;
      ctrl.incCurrentVideoTime(1);
      expect(positionMs()).toBe(before + 20);
    });

    // In a hidden tab the main thread does not tick between a give and a
    // take-back, so it cannot notice that the worklet drove in between.
    it.each([
      ["with the gap rule", () => create()],
      ["in sync mode", () => syncCtrl()],
    ])(
      "the time the worklet drove is not added again at a take-back without a tick in between (%s)",
      (_, make) => {
        setAvailableMs(3000);
        const ctrl = make();
        ctrl.incCurrentVideoTime(1); // the take
        now += 20;
        ctrl.incCurrentVideoTime(1); // 20 ms; no main tick after this

        now += 900;
        ctrl.releaseClock();
        state.setClockDriver(NODE); // the give
        now += 900;
        state.incCurrentTsSmp(900 * SMP_PER_MS); // the worklet drove 900 ms
        setAvailableMs(4800);
        state.setClockDriver(0); // the take-back
        now += 50;
        ctrl.incCurrentVideoTime(1);

        expect(positionMs()).toBe(920);
      },
    );
  });

  // The worklet does not run while its context is suspended, so it cannot
  // see that the main thread held the clock in between. What the main
  // thread published then must not outlive the give.
  it("a worklet that gets the clock again replaces a waiting decision published in between", () => {
    setAvailableMs(4000);
    const main = create();
    const worklet = create({ clockId: NODE });
    state.setClockDriver(NODE);
    worklet.checkStateAndLoadCurrentTsUs();
    worklet.incCurrentAudioSamples(128);
    expect(state.isWaitingForData()).toBe(false);

    // the context stops: the main thread drives and the stream stalls
    state.setClockDriver(0);
    main.incCurrentVideoTime(1);
    setAvailableMs(20);
    now += 20;
    main.incCurrentVideoTime(1);
    expect(state.isWaitingForData()).toBe(true);

    // data returns, below the start level, and the context runs again: the
    // worklet continues the wait the main thread published
    setAvailableMs(1500);
    state.setClockDriver(NODE);
    worklet.checkStateAndLoadCurrentTsUs();
    worklet.incCurrentAudioSamples(128);
    expect(state.isWaitingForData()).toBe(true);
    expect(worklet.isPending()).toBe(true);

    // and ends it at the start level
    setAvailableMs(3000);
    worklet.checkStateAndLoadCurrentTsUs();
    worklet.incCurrentAudioSamples(128);
    expect(state.isWaitingForData()).toBe(false);
    main.checkStateAndLoadCurrentTsUs();
    expect(main.isPending()).toBe(false);
  });

  it("a decision made elsewhere is taken over once, also before the next decision", () => {
    setAvailableMs(4000);
    const worklet = create({ clockId: NODE });
    state.setClockDriver(NODE);
    worklet.checkStateAndLoadCurrentTsUs(); // decides "playing"
    state.setWaitingForData(true); // the main thread decided in between
    const speed = vi.spyOn(state, "setCurrentSpeed");

    // new parameters tick without deciding
    worklet.setParams({ latency: LATENCY_MS, tolerance: 3500 });
    worklet.setParams({ latency: LATENCY_MS, tolerance: 3500 });

    expect(speed).toHaveBeenCalledTimes(1); // one take
  });

  // The other direction: the worklet stopped while it waited, and the main
  // thread ended that wait and played on.
  it("a worklet that gets the clock again does not repeat a wait the main thread ended", () => {
    const aheadMs = (ms) => setAvailableMs(positionMs() + ms);
    const main = create();
    const worklet = create({ clockId: NODE });
    aheadMs(4000);
    state.setClockDriver(NODE);
    worklet.checkStateAndLoadCurrentTsUs();
    worklet.incCurrentAudioSamples(128);
    main.checkStateAndLoadCurrentTsUs();

    aheadMs(20); // a stall: the worklet publishes "waiting"
    worklet.checkStateAndLoadCurrentTsUs();
    worklet.incCurrentAudioSamples(128);
    expect(state.isWaitingForData()).toBe(true);

    state.setClockDriver(0); // the context stops: the main thread drives
    now += 16;
    main.incCurrentVideoTime(1);
    aheadMs(3200); // data returns: the main thread ends the wait and plays
    for (let i = 0; i < 26; i++) {
      now += 16;
      main.incCurrentVideoTime(1);
    }
    expect(state.isWaitingForData()).toBe(false);

    // the context runs again with less than the start level buffered
    main.releaseClock();
    state.setClockDriver(NODE);
    const before = positionMs();
    worklet.checkStateAndLoadCurrentTsUs();
    worklet.incCurrentAudioSamples(480);

    expect(state.isWaitingForData()).toBe(false);
    expect(positionMs()).toBe(before + 10);
  });
});

describe("LatencyController: a latency decrease and the seek interval", () => {
  let state;
  let now;

  beforeEach(() => {
    now = 1000;
    state = new StateManager(createSharedBuffer(SLOTS * 4));
    state.setPlaybackStartTsUs(START_US);
    state.setWaitingForData(false);
  });

  const positionMs = () => state.getCurrentTsSmp() / SMP_PER_MS;
  const setAvailableMs = (ms) => state.setVideoLatestTsUs(START_US + ms * 1000);

  it("a decrease that leaves exactly the new latency buffered does not undo the last seek's interval", () => {
    setAvailableMs(2000);
    const ctrl = createController(state);
    ctrl._getCurTimeMs = () => now;
    ctrl.incCurrentVideoTime(1); // the take
    ctrl.setParams({ latency: 1000 }); // a seek by 1000 ms: 1000 ms buffered
    now += 200;
    ctrl.incCurrentVideoTime(1); // 800 ms buffered
    expect(positionMs()).toBe(1200);

    ctrl.setParams({ latency: 800 }); // nothing above the new latency
    expect(positionMs()).toBe(1200);

    // a burst during the start-up: the last seek was 200 ms ago, so the
    // start-up seek may not fire
    for (let i = 0; i < 6; i++) {
      setAvailableMs(positionMs() + 3000);
      now += 100;
      ctrl.incCurrentVideoTime(1);
    }

    expect(positionMs()).toBe(1800);
  });
});
