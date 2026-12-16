import "./mocks/logger-mock.js";
import { describe, it, expect, beforeEach } from "vitest";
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

function createController(state, latency = 3000) {
  const ctrl = new LatencyController(
    "test",
    state,
    new AudioConfig(48000, 1, 1024),
    { isApplicable: () => false, bufferToKeep: 0 },
    { latency, tolerance: latency + 500, video: true, audio: false },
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
