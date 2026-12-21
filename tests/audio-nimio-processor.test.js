import "./mocks/logger-mock.js";
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  vi,
} from "vitest";
import { StateManager } from "@/state-manager";
import { IDX } from "@/shared/values";
import { createSharedBuffer, isSharedBuffer } from "@/shared/shared-buffer";

// The worklet processor moves the playback clock only while the shared
// state names its node as the clock's driver. Until then it is silent, and
// it tells the engine once that it processes audio.

const SLOTS = Object.values(IDX).flat().length;
const NODE = 4;
const BLOCK = 128;

let Processor;

beforeAll(async () => {
  // the processor file registers itself in the worklet's global scope
  vi.stubGlobal(
    "AudioWorkletProcessor",
    class {
      constructor() {
        this.port = {
          start() {},
          postMessage: vi.fn(),
          addEventListener() {},
        };
      }
    },
  );
  vi.stubGlobal("registerProcessor", (name, cls) => {
    Processor = cls;
  });
  await import("@/audio/nimio-processor");
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("AudioNimioProcessor and the clock driver", () => {
  let state, proc, out;

  function createProcessor(extra = {}) {
    const sab = createSharedBuffer(SLOTS * 4);
    state = new StateManager(sab);
    return new Processor({
      outputChannelCount: [1],
      processorOptions: {
        instanceName: "test",
        stateSab: sab,
        stateSabShared: isSharedBuffer(sab),
        sampleRate: 48000,
        sampleCount: 1024,
        latency: 3000,
        latencyTolerance: 3500,
        idle: true,
        videoEnabled: true,
        clockId: NODE,
        ...extra,
      },
    });
  }

  function run() {
    out = [new Float32Array(BLOCK).fill(0.5)];
    return proc.process([], [out]);
  }

  function aliveMessages() {
    return proc.port.postMessage.mock.calls
      .map((c) => c[0])
      .filter((m) => m?.type === "clock-alive");
  }

  // a playback that has data: 4 s of video ahead of the position
  function startPlayback() {
    state.start();
    state.setPlaybackStartTsUs(1_000_000);
    state.setVideoLatestTsUs(5_000_000);
    state.setWaitingForData(false);
  }

  beforeEach(() => {
    proc = createProcessor();
  });

  it("reports alive once, on its first audio block", () => {
    startPlayback();
    run();
    run();
    run();

    expect(aliveMessages()).toEqual([{ type: "clock-alive", id: NODE }]);
  });

  it("reports alive while paused too", () => {
    startPlayback();
    state.pause();
    run();

    expect(aliveMessages()).toHaveLength(1);
  });

  it("reports nothing and ends processing when stopped", () => {
    expect(run()).toBe(false);
    expect(aliveMessages()).toEqual([]);
  });

  it("does not move the clock while it is not the driver", () => {
    startPlayback();
    run();

    // it keeps processing, or it could never be given the clock
    expect(run()).toBe(true);
    expect(state.getCurrentTsSmp()).toBe(0);
    expect(Array.from(out[0])).toEqual(new Array(BLOCK).fill(0));
  });

  it("the driver's silence while it waits for data is counted", () => {
    startPlayback();
    proc._audioBuffer = { read: vi.fn(() => BLOCK), isShareable: true };
    proc._idle = false;
    proc._latencyCtrl.audioEnabled = true; // no audio buffered: it waits
    state.setClockDriver(NODE);
    run();

    expect(state.getSilenceUs()).toBeGreaterThan(0);
  });

  it("moves the clock once it is the driver", () => {
    startPlayback();
    run();
    state.setClockDriver(NODE);
    run();

    expect(state.getCurrentTsSmp()).toBe(BLOCK);
  });

  it("does not drive under another node's id", () => {
    startPlayback();
    state.setClockDriver(NODE + 1);
    run();

    expect(state.getCurrentTsSmp()).toBe(0);
  });

  it("with audio: silent, reads nothing and counts no silence while not the driver", () => {
    startPlayback();
    state.setAudioLatestTsUs(5_000_000);
    const read = vi.fn(() => BLOCK);
    proc._audioBuffer = { read, isShareable: true };
    proc._idle = false;
    proc._latencyCtrl.audioEnabled = true;

    run();
    expect(read).not.toHaveBeenCalled();
    expect(Array.from(out[0])).toEqual(new Array(BLOCK).fill(0));
    expect(state.getSilenceUs()).toBe(0);
    expect(state.getCurrentTsSmp()).toBe(0);

    state.setClockDriver(NODE);
    run();
    expect(read).toHaveBeenCalledTimes(1);
    expect(state.getCurrentTsSmp()).toBe(BLOCK);
  });
});
