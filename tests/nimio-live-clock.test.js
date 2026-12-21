import { describe, it, expect, vi, beforeEach } from "vitest";
import { NimioLive } from "@/nimio-live";
import { StateManager } from "@/state-manager";
import { IDX } from "@/shared/values";
import { createSharedBuffer } from "@/shared/shared-buffer";

// The main thread drives the playback clock until the audio worklet has
// proved that it processes audio; then the engine names the worklet's node
// as the driver in the shared state. The engine is the only writer.

const SLOTS = Object.values(IDX).flat().length;
const NODE = 3;

// Minimal live engine: only what the clock hand-over touches.
function createEngine({ node = true, alive = false, running = false } = {}) {
  const live = Object.create(NimioLive.prototype);
  live._logger = { debug: vi.fn(), error: vi.fn() };
  live._state = new StateManager(createSharedBuffer(SLOTS * 4));
  live._audioNode = node ? { port: { postMessage: vi.fn() } } : null;
  live._audioNodeId = NODE;
  live._audioNodeAlive = alive;
  live._ctx = { running };
  live._latencyCtrl = { releaseClock: vi.fn(() => false) };
  live._audioCtxProvider = { isRunning: () => live._ctx.running };
  return live;
}

const alive = (id) => ({ data: { type: "clock-alive", id } });

describe("NimioLive gives the clock to the audio worklet", () => {
  it("when the node exists, its context runs and it reported alive", () => {
    const live = createEngine({ alive: true, running: true });

    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(NODE);
  });

  it("not before the node reported alive", () => {
    const live = createEngine({ running: true });

    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(0);
  });

  it("not while the context is not running", () => {
    const live = createEngine({ alive: true });

    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(0);
  });

  it("not without a node", () => {
    const live = createEngine({ node: false, alive: true, running: true });

    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(0);
  });

  it("leaves a driver slot that names the current node", () => {
    const live = createEngine({ alive: true, running: true });
    live._state.setClockDriver(NODE);
    const write = vi.spyOn(live._state, "setClockDriver");

    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(NODE);
    expect(write).not.toHaveBeenCalled();
  });

  it("writes the slot once, not on every check", () => {
    const live = createEngine({ alive: true, running: true });
    const write = vi.spyOn(live._state, "setClockDriver");

    live._checkClockDriver();
    live._checkClockDriver();

    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe("NimioLive resyncs a stale position before it gives the clock", () => {
  it("a give calls releaseClock() once, before the driver slot is written", () => {
    const live = createEngine({ alive: true, running: true });
    const order = [];
    live._latencyCtrl.releaseClock.mockImplementation(() => {
      order.push("resync");
      return true;
    });
    const write = vi.spyOn(live._state, "setClockDriver");
    write.mockImplementation(() => order.push("write"));

    live._checkClockDriver();

    expect(live._latencyCtrl.releaseClock).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["resync", "write"]);
  });

  it("no call while the give conditions do not hold", () => {
    for (const opts of [
      { running: true },
      { alive: true },
      { node: false, alive: true, running: true },
    ]) {
      const live = createEngine(opts);
      live._checkClockDriver();
      expect(live._latencyCtrl.releaseClock).not.toHaveBeenCalled();
    }
  });

  it("no call when the slot already names the current node", () => {
    const live = createEngine({ alive: true, running: true });
    live._state.setClockDriver(NODE);

    live._checkClockDriver();

    expect(live._latencyCtrl.releaseClock).not.toHaveBeenCalled();
  });

  it("no call on a take-back", () => {
    const live = createEngine({ alive: true, running: true });
    live._state.setClockDriver(NODE);

    live._ctx.running = false;
    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(0);
    expect(live._latencyCtrl.releaseClock).not.toHaveBeenCalled();
  });
});

describe("NimioLive and the worklet's alive report", () => {
  it("alive from the current node while the context runs: the clock is given", () => {
    const live = createEngine({ running: true });

    live._onAudioNodeMessage(alive(NODE));

    expect(live._audioNodeAlive).toBe(true);
    expect(live._state.getClockDriver()).toBe(NODE);
  });

  it("alive first: the clock is given at the next check once the context runs", () => {
    const live = createEngine();

    live._onAudioNodeMessage(alive(NODE));
    expect(live._state.getClockDriver()).toBe(0);

    live._ctx.running = true;
    live._checkClockDriver(); // what a state change of the context calls
    expect(live._state.getClockDriver()).toBe(NODE);
  });

  it("alive from a node that is not the current one is ignored", () => {
    const live = createEngine({ running: true });

    live._onAudioNodeMessage(alive(NODE - 1));

    expect(live._audioNodeAlive).toBe(false);
    expect(live._state.getClockDriver()).toBe(0);
  });

  it("other port messages are ignored", () => {
    const live = createEngine({ running: true });

    live._onAudioNodeMessage({ data: { type: "state:update", id: NODE } });
    live._onAudioNodeMessage({ data: null });

    expect(live._audioNodeAlive).toBe(false);
  });
});

describe("NimioLive takes the clock back", () => {
  it("the node drives and the context stops running: the main thread drives", () => {
    const live = createEngine({ alive: true, running: true });
    live._checkClockDriver();
    expect(live._state.getClockDriver()).toBe(NODE);

    live._ctx.running = false;
    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(0);
  });

  it("the node drives and the context runs: the slot is not written", () => {
    const live = createEngine({ alive: true, running: true });
    live._state.setClockDriver(NODE);
    const write = vi.spyOn(live._state, "setClockDriver");

    live._checkClockDriver();

    expect(write).not.toHaveBeenCalled();
    expect(live._state.getClockDriver()).toBe(NODE);
  });

  it("the context runs again: the same node gets the clock without a new alive report", () => {
    const live = createEngine({ alive: true, running: true });
    live._checkClockDriver();
    live._ctx.running = false;
    live._checkClockDriver();
    expect(live._state.getClockDriver()).toBe(0);

    live._ctx.running = true;
    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(NODE);
    expect(live._audioNodeAlive).toBe(true);
  });

  it("the slot names a node the engine no longer has: the clock is taken back", () => {
    const live = createEngine({ node: false });
    live._state.setClockDriver(NODE);

    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(0);
  });

  // A node that is gone or was replaced cannot drive, whatever its context
  // does: the slot must not keep naming it while the context runs.
  it("the slot names a node the engine no longer has and the context runs: the clock is taken back", () => {
    const live = createEngine({ node: false, running: true });
    live._state.setClockDriver(NODE);

    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(0);
    expect(live._latencyCtrl.releaseClock).not.toHaveBeenCalled();
  });

  it("the slot names a replaced node, the new one is not alive yet: the main thread drives", () => {
    const live = createEngine({ running: true });
    live._state.setClockDriver(9);

    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(0);
    expect(live._latencyCtrl.releaseClock).not.toHaveBeenCalled();
  });

  it("the slot names a replaced node, the new one is alive: the new node gets the clock", () => {
    const live = createEngine({ alive: true, running: true });
    live._state.setClockDriver(9);
    const write = vi.spyOn(live._state, "setClockDriver");

    live._checkClockDriver();

    expect(live._state.getClockDriver()).toBe(NODE);
    expect(write.mock.calls).toEqual([[0], [NODE]]);
    expect(live._latencyCtrl.releaseClock).toHaveBeenCalledTimes(1);
  });

  it("a stale slot is cleared once across repeated checks", () => {
    const live = createEngine({ node: false, running: true });
    live._state.setClockDriver(NODE);
    const write = vi.spyOn(live._state, "setClockDriver");

    live._checkClockDriver();
    live._checkClockDriver();

    expect(write).toHaveBeenCalledTimes(1);
  });

  it("the slot is 0, no node, the context is not running: nothing is written", () => {
    const live = createEngine({ node: false });
    const write = vi.spyOn(live._state, "setClockDriver");

    live._checkClockDriver();

    expect(write).not.toHaveBeenCalled();
  });

  it("a take-back writes the slot once across repeated checks", () => {
    const live = createEngine({ alive: true, running: true });
    live._checkClockDriver();
    live._ctx.running = false;
    const write = vi.spyOn(live._state, "setClockDriver");

    live._checkClockDriver();
    live._checkClockDriver();
    live._checkClockDriver();

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(0);
  });
});

describe("NimioLive clock state on stop and reset", () => {
  it("_resetClockState(): the main thread drives and playback waits for data", () => {
    const live = createEngine();
    live._state.setClockDriver(NODE);
    live._state.setWaitingForData(false);

    live._resetClockState();

    expect(live._state.getClockDriver()).toBe(0);
    expect(live._state.isWaitingForData()).toBe(true);
  });

  // stop() and every new playback go through _resetPlayback().
  it("_resetPlayback() resets the clock state", () => {
    const live = createEngine();
    const part = () => ({ reset: vi.fn(), stop: vi.fn(), clear: vi.fn() });
    live._playGen = 0;
    live._config = {};
    live._ui = part();
    live._videoBuffer = part();
    live._vuMeterSvc = part();
    live._latencyCtrl = part();
    live._advertizerEval = part();
    live._workletLogReceiver = part();
    live._decoderFlows = { video: null, audio: null };
    live._stopAudio = vi.fn(); // drops the node; has its own tests
    live._cancelPauseTimeout = vi.fn();
    live._state.setClockDriver(NODE);
    live._state.setWaitingForData(false);

    live._resetPlayback();

    expect(live._state.getClockDriver()).toBe(0);
    expect(live._state.isWaitingForData()).toBe(true);
  });
});
