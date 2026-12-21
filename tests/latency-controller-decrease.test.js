import "./mocks/logger-mock.js";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { LatencyController } from "@/latency-controller";
import { NimioLive } from "@/nimio-live";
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

// A latency decrease moves the position forward. It may only skip what is
// buffered above the new latency: with nothing buffered, as on a stopped
// player, the clock would run ahead of the stream before playback starts.
describe("LatencyController: a latency decrease", () => {
  let state;

  beforeEach(() => {
    state = new StateManager(createSharedBuffer(SLOTS * 4));
  });

  describe("with nothing buffered (stopped or not started)", () => {
    it.each([100, 500, 2999])("to %s ms leaves the clock at 0", (latency) => {
      const ctrl = createController(state);

      ctrl.setParams({ latency });

      expect(state.getCurrentTsSmp()).toBe(0);
    });

    it("leaves the clock at 0 after a playback was stopped", () => {
      state.setPlaybackStartTsUs(START_US);
      state.setVideoLatestTsUs(START_US + 5_000_000);
      const ctrl = createController(state);
      ctrl.checkStateAndLoadCurrentTsUs();
      state.incCurrentTsSmp(1000 * SMP_PER_MS); // played for a second
      ctrl.checkStateAndLoadCurrentTsUs();
      // what the engine's stop does
      ctrl.reset();
      state.setPlaybackStartTsUs(0);
      state.setVideoLatestTsUs(0);
      state.resetCurrentTsSmp();

      ctrl.setParams({ latency: 100 });

      expect(state.getCurrentTsSmp()).toBe(0);
    });

    it("still takes the new latency", () => {
      const ctrl = createController(state);

      ctrl.setParams({ latency: 100 });

      expect(ctrl._latencyMs).toBe(100);
      expect(ctrl._startThreshUs).toBe(98_000);
    });

    it("setParameters() on a stopped engine leaves the clock at 0", () => {
      const live = Object.create(NimioLive.prototype);
      live._logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      live._config = { latency: 3000, latencyTolerance: 0, syncBuffer: 0 };
      live._latencyCtrl = createController(state);
      // the engine asks the shared state which side drives the clock
      live._state = state;

      live.setParameters({ latency: 10 });

      expect(live._config.latency).toBe(100);
      expect(live._latencyCtrl._latencyMs).toBe(100);
      expect(state.getCurrentTsSmp()).toBe(0);
    });
  });

  describe("with data buffered", () => {
    beforeEach(() => {
      state.setPlaybackStartTsUs(START_US);
      state.setVideoLatestTsUs(START_US + 5_000_000); // 5 s buffered
    });

    it("moves the position by the difference", () => {
      const ctrl = createController(state);
      ctrl.checkStateAndLoadCurrentTsUs();

      ctrl.setParams({ latency: 1000 });

      expect(state.getCurrentTsSmp()).toBe(2000 * SMP_PER_MS);
    });

    it("moves the position by the difference before the first tick", () => {
      const ctrl = createController(state);

      ctrl.setParams({ latency: 1000 });

      expect(state.getCurrentTsSmp()).toBe(2000 * SMP_PER_MS);
    });

    it("measures the buffer from the current position", () => {
      const ctrl = createController(state);
      ctrl.checkStateAndLoadCurrentTsUs();
      state.incCurrentTsSmp(3500 * SMP_PER_MS); // moved since the last tick

      ctrl.setParams({ latency: 1000 });

      // 1500 ms are buffered now: 500 ms above the new latency
      expect(state.getCurrentTsSmp()).toBe(4000 * SMP_PER_MS);
    });

    it("leaves the new latency buffered when less than the old one is", () => {
      state.setVideoLatestTsUs(START_US + 2_000_000);
      const ctrl = createController(state);
      ctrl.checkStateAndLoadCurrentTsUs();

      ctrl.setParams({ latency: 300 });

      expect(state.getCurrentTsSmp()).toBe(1700 * SMP_PER_MS);
    });

    it.each([300, 200])(
      "does not move with %s ms buffered and a new latency of 300 ms",
      (bufferedMs) => {
        state.setVideoLatestTsUs(START_US + bufferedMs * 1000);
        const ctrl = createController(state);
        ctrl.checkStateAndLoadCurrentTsUs();

        ctrl.setParams({ latency: 300 });

        expect(state.getCurrentTsSmp()).toBe(0);
      },
    );
  });

  // The buffer is the smaller of the two: video alone is not playable
  // while audio is expected.
  it("does not move with audio enabled and only video buffered", () => {
    state.setPlaybackStartTsUs(START_US);
    state.setVideoLatestTsUs(START_US + 5_000_000);
    const ctrl = createController(state, 3000, { audio: true });
    ctrl.checkStateAndLoadCurrentTsUs();

    ctrl.setParams({ latency: 1000 });

    expect(state.getCurrentTsSmp()).toBe(0);
  });

  it("moves by the difference with audio and video buffered", () => {
    state.setPlaybackStartTsUs(START_US);
    state.setVideoLatestTsUs(START_US + 5_000_000);
    state.setAudioLatestTsUs(START_US + 5_000_000);
    const ctrl = createController(state, 3000, { audio: true });
    ctrl.checkStateAndLoadCurrentTsUs();

    ctrl.setParams({ latency: 1000 });

    expect(state.getCurrentTsSmp()).toBe(2000 * SMP_PER_MS);
  });

  it("a latency increase does not move the position", () => {
    state.setPlaybackStartTsUs(START_US);
    state.setVideoLatestTsUs(START_US + 5_000_000);
    const ctrl = createController(state);
    ctrl.checkStateAndLoadCurrentTsUs();

    ctrl.setParams({ latency: 4000 });

    expect(state.getCurrentTsSmp()).toBe(0);
  });
});
