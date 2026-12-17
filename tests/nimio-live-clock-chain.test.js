import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { releaseInstances } from "@/shared/service";

// The whole chain on real parts: a state change of the audio context reaches
// the provider, the provider's subscribers, the engine's clock check and the
// driver slot of the shared state. Only the browser objects are faked: the
// audio context, the worklet node and the transport worker.
vi.mock("@/grabber", () => ({
  MediaGrabber: {
    getInstance() {
      return { setRate() {}, onScreenshotReady() {}, start() {}, stop() {} };
    },
  },
}));

class FakeWorker {
  constructor() {
    this.postMessage = vi.fn();
    this.terminate = vi.fn();
  }
}

const fakeAudioNode = (ctx) => ({
  context: ctx,
  connect: vi.fn(),
  disconnect: vi.fn(),
});

let contexts;
let nodes;

class FakeAudioContext {
  constructor(opts) {
    this.sampleRate = opts.sampleRate;
    this.state = FakeAudioContext.initialState;
    this.currentTime = 0;
    this.destination = { maxChannelCount: 2, channelCount: 2 };
    this.audioWorklet = { addModule: () => Promise.resolve() };
    this.resume = vi.fn(() => Promise.resolve());
    this.close = vi.fn(() => {
      this.state = "closed";
      return Promise.resolve();
    });
    this.createGain = () => ({
      ...fakeAudioNode(this),
      gain: { value: 1, setValueAtTime: vi.fn() },
    });
    contexts.push(this);
  }
}

class FakeAudioWorkletNode {
  constructor(ctx, name, options) {
    Object.assign(this, fakeAudioNode(ctx));
    this.clockId = options.processorOptions.clockId;
    this.handlers = [];
    this.port = {
      start: vi.fn(),
      postMessage: vi.fn(),
      addEventListener: (type, h) => this.handlers.push(h),
      removeEventListener: vi.fn(),
    };
    nodes.push(this);
  }

  // what the worklet posts once it processes audio
  reportAlive() {
    const event = { data: { type: "clock-alive", id: this.clockId } };
    for (const h of this.handlers) h(event);
  }
}

import { NimioLive } from "@/nimio-live";

const config = {
  streamUrl: "wss://example.test/live",
  fullBufferMs: 1000,
  latency: 500,
  latencyTolerance: 0,
  reconnects: 0,
  startOffset: 0,
  workletLogs: false,
  autoplay: false,
  volumeId: "chain",
};

describe("NimioLive: audio context state to the clock driver slot", () => {
  let name = 0;
  let instName;
  let live;

  const setState = (ctx, state) => {
    ctx.state = state;
    ctx.onstatechange?.();
  };
  const driver = () => live._state.getClockDriver();

  // A real engine with an audio node on a context in the given state
  const start = async (initialState) => {
    FakeAudioContext.initialState = initialState;
    live = new NimioLive(
      instName,
      { hideControls: vi.fn(), clear: vi.fn() },
      config,
    );
    await live._initAudioProcessor(48000, 2);
    expect(nodes).toHaveLength(1);
    return { ctx: contexts[0], node: nodes[0] };
  };

  beforeEach(() => {
    contexts = [];
    nodes = [];
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    instName = `chain-${++name}`;
  });

  afterEach(() => {
    if (live && !live._destroyed) live.destroy();
    live = undefined;
    releaseInstances(instName);
    vi.unstubAllGlobals();
  });

  it("a blocked context that starts running gives the clock to the node that reported alive", async () => {
    const { ctx, node } = await start("suspended");
    node.reportAlive();
    expect(driver()).toBe(0);
    expect(live._latencyCtrl.isDriver()).toBe(true);

    setState(ctx, "running");

    expect(driver()).toBe(node.clockId);
    expect(live._latencyCtrl.isDriver()).toBe(false);
  });

  it("a running context alone does not give the clock: the node must report alive", async () => {
    const { ctx, node } = await start("suspended");

    setState(ctx, "running");
    expect(driver()).toBe(0);

    node.reportAlive();
    expect(driver()).toBe(node.clockId);
  });

  it.each(["suspended", "interrupted"])(
    "a context that becomes %s gives the clock back to the main thread, and running again returns it to the same node",
    async (stopped) => {
      const { ctx, node } = await start("running");
      node.reportAlive();
      expect(driver()).toBe(node.clockId);

      setState(ctx, stopped);
      expect(driver()).toBe(0);
      expect(live._latencyCtrl.isDriver()).toBe(true);

      setState(ctx, "running"); // no second alive report
      expect(driver()).toBe(node.clockId);
    },
  );

  it("after destroy() a state change of the old context writes nothing", async () => {
    const { ctx, node } = await start("running");
    node.reportAlive();

    live.destroy();
    const check = vi.spyOn(live, "_checkClockDriver");
    setState(ctx, "suspended");
    setState(ctx, "running");

    expect(check).not.toHaveBeenCalled();
  });

  it("a give first moves a position that stood still to the latency behind the newest data", async () => {
    const START_US = 1_000_000;
    const { ctx, node } = await start("suspended");
    node.reportAlive();
    // playback has data and the main thread has not ticked (a hidden tab)
    live._state.setPlaybackStartTsUs(START_US);
    live._state.setVideoLatestTsUs(START_US + 4_000_000);
    live._state.setAudioLatestTsUs(START_US + 4_000_000);
    live._state.setWaitingForData(false);

    setState(ctx, "running");

    expect(driver()).toBe(node.clockId);
    const positionMs = live._state.getCurrentTsSmp() / 48;
    expect(positionMs).toBe(4000 - config.latency);
  });
});
