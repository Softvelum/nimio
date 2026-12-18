import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { releaseInstances } from "@/shared/service";

// A real engine that cannot get an audio worklet: it is in no-audio state
// and no node will ever report alive, so the render loop has to move the
// clock on the main thread. Only the browser objects are faked: the audio
// context, the worklet node and the transport worker.
vi.mock("@/grabber", () => ({
  MediaGrabber: {
    getInstance() {
      return { setRate() {}, onScreenshotReady() {}, start() {}, stop() {} };
    },
  },
}));

let workers;

class FakeWorker {
  constructor() {
    this.postMessage = vi.fn();
    this.terminate = vi.fn();
    this._listeners = [];
    workers.push(this);
  }

  addEventListener(type, fn) {
    if (type === "message") this._listeners.push(fn);
  }

  removeEventListener(type, fn) {
    this._listeners = this._listeners.filter((l) => l !== fn);
  }

  // What the worker would post to the page
  emit(data) {
    return Promise.all(this._listeners.map((l) => l({ data })));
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
    // a browser may ignore the requested rate
    this.sampleRate = FakeAudioContext.forcedSampleRate ?? opts.sampleRate;
    this.state = FakeAudioContext.initialState;
    this.currentTime = 0;
    this.destination = { maxChannelCount: 2, channelCount: 2 };
    if (FakeAudioContext.worklet) {
      this.audioWorklet = { addModule: () => Promise.resolve() };
    }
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

const baseConfig = {
  streamUrl: "wss://example.test/live",
  fullBufferMs: 1000,
  latency: 500,
  latencyTolerance: 0,
  reconnects: 0,
  startOffset: 0,
  workletLogs: false,
  autoplay: false,
  volumeId: "noworklet",
};

const START_US = 1_000_000;

describe("NimioLive without an audio worklet: the main thread drives video", () => {
  let name = 0;
  let instName;
  let live;
  let nowMs; // the main-thread controller's clock

  const create = (extra = {}) => {
    live = new NimioLive(
      instName,
      { hideControls: vi.fn(), clear: vi.fn() },
      { ...baseConfig, ...extra },
    );
    return live;
  };

  // A started playback with video buffered ahead, as after the first frames
  const begin = (startUs = START_US) => {
    vi.stubGlobal("requestAnimationFrame", vi.fn());
    nowMs = 10_000;
    live._latencyCtrl._getCurTimeMs = () => nowMs;
    live._state.start();
    live._latencyCtrl.start();
    if (startUs) {
      live._playbackStartTsUs = startUs;
      live._state.setPlaybackStartTsUs(startUs);
    }
    live._state.setVideoLatestTsUs(START_US + 4_000_000);
  };

  // Render-loop callbacks 100 ms apart: less than the 1000 ms gap constant
  const tick = (times = 5) => {
    for (let i = 0; i < times; i++) {
      nowMs += 100;
      live._renderVideoFrame(live._playGen);
    }
  };
  const position = () => live._state.getCurrentTsSmp();
  const noWorklet = () =>
    live._noAudio === true &&
    !live._audioNode &&
    live._audioWorkletReady === null;

  const expectMainThreadDrives = () => {
    expect(noWorklet()).toBe(true);
    begin();
    tick();
    expect(position()).toBeGreaterThan(0);
    expect(live._state.getClockDriver()).toBe(0);
  };

  beforeEach(() => {
    contexts = [];
    nodes = [];
    workers = [];
    FakeAudioContext.initialState = "suspended";
    FakeAudioContext.forcedSampleRate = null;
    FakeAudioContext.worklet = true;
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    instName = `noworklet-${++name}`;
  });

  afterEach(() => {
    if (live && !live._destroyed) live.destroy();
    live = undefined;
    releaseInstances(instName);
    vi.unstubAllGlobals();
  });

  describe("ways into the state", () => {
    it("no AudioContext in the browser", async () => {
      vi.stubGlobal("AudioContext", undefined);
      vi.stubGlobal("webkitAudioContext", undefined);
      create();

      await live._initAudioProcessor(44100, 2);

      expect(contexts).toHaveLength(0);
      expectMainThreadDrives();
    });

    it("the context comes back with another sample rate", async () => {
      FakeAudioContext.forcedSampleRate = 48000;
      create();

      await live._initAudioProcessor(44100, 2);

      expectMainThreadDrives();
    });

    it("the context has no audioWorklet", async () => {
      FakeAudioContext.worklet = false;
      create();

      await live._initAudioProcessor(48000, 2);

      expectMainThreadDrives();
    });

    it("audio decoding fails before the playback start", async () => {
      create();
      begin(0);
      const emit = vi.spyOn(live._eventBus, "emit");

      live._onDecodingError("audio");
      expect(noWorklet()).toBe(true);
      // video is still there: the engine goes on without audio
      expect(live._state.isStopped()).toBe(false);
      expect(emit).not.toHaveBeenCalledWith(
        "aux:playback-error",
        expect.anything(),
      );
      await live._onVideoStartTsNotSet({ timestamp: START_US });
      expect(live._playbackStartTsUs).toBe(START_US);
      tick();

      expect(position()).toBeGreaterThan(0);
      expect(live._state.getClockDriver()).toBe(0);
    });

    it("no-audio mode cannot start its idle worklet", async () => {
      FakeAudioContext.worklet = false;
      create();

      await live._startNoAudioMode();

      expectMainThreadDrives();
    });

    it("no-audio mode whose context constructor throws", async () => {
      vi.stubGlobal(
        "AudioContext",
        class {
          constructor() {
            throw new DOMException("unsupported rate", "NotSupportedError");
          }
        },
      );
      create();

      await live._startNoAudioMode();

      expectMainThreadDrives();
    });

    it("videoOnly without a worklet, and again on a replay", async () => {
      FakeAudioContext.worklet = false;
      create({ videoOnly: true });

      // what the transport does for a stream without an audio track
      live._state.start();
      await live._onAudioSetupReceived({});
      expectMainThreadDrives();

      live._resetPlayback();
      expect(noWorklet()).toBe(true);
      live._state.start();
      await live._onAudioSetupReceived({});
      begin();
      const p = position();
      tick();

      expect(position()).toBeGreaterThan(p);
      expect(live._state.getClockDriver()).toBe(0);
    });

    it("every decoded audio frame fails the set-up again and video keeps playing", async () => {
      FakeAudioContext.worklet = false;
      create();
      live._audioConfig = { sampleRate: 48000, numberOfChannels: 2 };
      const audioFrame = {
        sampleRate: 48000,
        numberOfChannels: 2,
        decTimestamp: START_US,
      };

      expect(await live._onAudioStartTsNotSet(audioFrame)).toBe(false);
      expect(noWorklet()).toBe(true);
      begin();
      tick();
      const p = position();
      expect(p).toBeGreaterThan(0);

      expect(await live._onAudioStartTsNotSet(audioFrame)).toBe(false);
      tick();

      expect(noWorklet()).toBe(true);
      expect(position()).toBeGreaterThan(p);
      expect(live._state.getClockDriver()).toBe(0);
    });
  });

  describe("the first frames without a worklet", () => {
    it("a decoded frame is drawn and closed, and the playback start is announced once", async () => {
      FakeAudioContext.worklet = false;
      create();
      await live._startNoAudioMode();
      expect(noWorklet()).toBe(true);
      live._ui.drawFrame = vi.fn();
      const started = vi.fn();
      live._eventBus.on("nimio:playback-start", started);
      const frames = [0, 1, 2].map((i) => ({
        timestamp: START_US + i * 200_000,
        close: vi.fn(),
      }));
      frames.forEach((f) => live._videoBuffer.pushFrame(f));

      begin();
      tick(8);

      expect(live._ui.drawFrame).toHaveBeenCalledWith(frames[0], false);
      expect(live._ui.drawFrame.mock.calls.length).toBeGreaterThan(1);
      expect(frames[0].close).toHaveBeenCalledTimes(1);
      expect(started).toHaveBeenCalledTimes(1);
      expect(live._playbackStarted).toBe(true);
    });
  });

  describe("playback services without a worklet", () => {
    it("the grabber is started once with the playback start", async () => {
      FakeAudioContext.worklet = false;
      create();
      await live._startNoAudioMode();
      expect(noWorklet()).toBe(true);
      live._ui.drawFrame = vi.fn();
      live._grabber = {
        start: vi.fn(),
        stop: vi.fn(),
        handleLiveFrame: vi.fn(),
      };
      [0, 1, 2].forEach((i) =>
        live._videoBuffer.pushFrame({
          timestamp: START_US + i * 200_000,
          close: vi.fn(),
        }),
      );

      begin();
      tick(8);

      expect(live._grabber.start).toHaveBeenCalledTimes(1);
      expect(live._grabber.start).toHaveBeenCalledWith("live");
    });

    it("a lowered latency moves the position on the main thread", async () => {
      FakeAudioContext.worklet = false;
      create({ latency: 3000 });
      await live._startNoAudioMode();
      expect(noWorklet()).toBe(true);
      begin();
      tick();
      const newestUs = START_US + 4_000_000;
      const beforeUs = live._latencyCtrl.getCurrentTsUs();
      const availMs = (newestUs - beforeUs) / 1000;
      expect(availMs).toBeGreaterThan(1000);

      live.setParameters({ latency: 1000 });

      // what is buffered above the new latency, at most the difference
      const movedMs = (live._latencyCtrl.getCurrentTsUs() - beforeUs) / 1000;
      expect(movedMs).toBeCloseTo(Math.min(2000, availMs - 1000), 0);
      expect(movedMs).toBeGreaterThan(0);
      expect(nodes.length).toBe(0);
    });
  });

  describe("start-up from the decoder's first frames, without a worklet", () => {
    // The transport callbacks and the real video decoder flow run; only the
    // decoder worker's messages are made up.
    it("a stream without audio: decoded frames set the playback start, fill the buffer and are drawn", async () => {
      FakeAudioContext.worklet = false;
      create();
      vi.stubGlobal("requestAnimationFrame", vi.fn());
      nowMs = 10_000;
      live._latencyCtrl._getCurTimeMs = () => nowMs;
      live._state.start();
      live._latencyCtrl.start();
      live._ui.drawFrame = vi.fn();
      const started = vi.fn();
      live._eventBus.on("nimio:playback-start", started);

      // the stream list an SLDP status brings; codec support is not probed
      live._context._checkSupportedCodecs = async () => ({
        video: { "avc1.42001f": true },
        audio: {},
      });
      await live._context.setStreams([
        {
          stream: "live/stream",
          stream_info: {
            resolution: "640x360",
            vcodec: "avc1.42001f",
            bandwidth: "500000",
            vtimescale: "1000",
          },
        },
      ]);
      live._context.setCurrentStream("video", 0, 1);

      live._onVideoSetupReceived({
        trackId: 1,
        timescale: 1000,
        config: { codec: "avc1.42001f" },
      });
      const decoder = workers.at(-1);
      live._onVideoCodecDataReceived({ trackId: 1, data: new Uint8Array(4) });
      await live._onAudioSetupReceived({}); // no audio track
      expect(noWorklet()).toBe(true);

      const frames = Array.from({ length: 50 }, (_, i) => ({
        timestamp: START_US + i * 40_000,
        close: vi.fn(),
      }));
      for (const videoFrame of frames) {
        await decoder.emit({
          type: "decodedFrame",
          videoFrame,
          decoderQueue: 0,
          decoderLatency: 0,
        });
      }

      expect(live._playbackStartTsUs).toBe(START_US);
      expect(live._state.getPlaybackStartTsUs()).toBe(START_US);
      expect(live._state.getVideoLatestTsUs()).toBe(frames.at(-1).timestamp);
      expect(live._ui.drawFrame).not.toHaveBeenCalled();

      tick(8);

      expect(live._state.getClockDriver()).toBe(0);
      expect(position()).toBeGreaterThan(0);
      expect(live._ui.drawFrame).toHaveBeenCalledWith(frames[0], false);
      expect(frames[0].close).toHaveBeenCalledTimes(1);
      expect(started).toHaveBeenCalledTimes(1);
    });
  });

  describe("sync mode without a worklet", () => {
    it("after a hidden tab with a stalled stream the position stops at the newest data", async () => {
      FakeAudioContext.worklet = false;
      create({ syncBuffer: 1000 });
      await live._startNoAudioMode();
      expect(noWorklet()).toBe(true);
      begin();
      tick();
      const newestUs = START_US + 4_000_000;

      nowMs += 10_000; // no render-loop callback and no new data meanwhile
      tick(1);

      expect(live._latencyCtrl.getCurrentTsUs()).toBe(newestUs);
    });

    // Without a node the engine's controller is the only one that can apply
    // the sync offset.
    const syncAt = (aheadMs) => {
      const policy = live._latencyCtrl._syncModePolicy;
      policy._getCurTimeMs = () => nowMs;
      const curMs = live._latencyCtrl.getCurrentTsUs() / 1000;
      live._onSyncModeParams({
        playerTimeMs: nowMs - 1000 - curMs - aheadMs,
        serverTimeMs: 0,
      });
      live._initSyncModeParams({ chunkType: "key", showTime: 0, pts: 0 });
    };

    it("the sync offset reaches the engine's controller without a node", async () => {
      FakeAudioContext.worklet = false;
      create({ syncBuffer: 1000 });
      await live._startNoAudioMode();
      expect(noWorklet()).toBe(true);
      begin();
      tick();
      const offset = vi.spyOn(live._latencyCtrl, "syncModePtsOffset", "set");

      syncAt(2500);

      expect(Number.isFinite(live._syncModeParams.ptsOffsetMs)).toBe(true);
      expect(offset).toHaveBeenCalledWith(live._syncModeParams.ptsOffsetMs);
    });

    it("the position is moved to the synchronised one", async () => {
      FakeAudioContext.worklet = false;
      create({ syncBuffer: 1000 });
      await live._startNoAudioMode();
      begin();
      tick();
      const beforeUs = live._latencyCtrl.getCurrentTsUs();

      syncAt(2500);
      tick(1);

      const movedMs = (live._latencyCtrl.getCurrentTsUs() - beforeUs) / 1000;
      expect(movedMs).toBeGreaterThanOrEqual(2500);
      expect(movedMs).toBeLessThanOrEqual(2700);
    });

    // The main thread drives until a worklet reports alive, so it applies
    // the offset for that time even though a node exists.
    it("a node that has not reported alive: the main thread synchronises", async () => {
      create({ syncBuffer: 1000 });
      // not awaited: the set-up waits for the node to answer the sync clock
      // handshake, and this node answers nothing
      live._startNoAudioMode();
      await vi.waitFor(() => expect(nodes.length).toBe(1));
      expect(live._audioNode).toBeTruthy();
      expect(live._state.getClockDriver()).toBe(0);
      begin();
      tick();
      const beforeUs = live._latencyCtrl.getCurrentTsUs();

      syncAt(2500);
      tick(1);

      const movedMs = (live._latencyCtrl.getCurrentTsUs() - beforeUs) / 1000;
      expect(movedMs).toBeGreaterThanOrEqual(2500);
      expect(movedMs).toBeLessThanOrEqual(2700);
      const sent = nodes[0].port.postMessage.mock.calls.filter(
        ([m]) => m.type === "sync-mode-params",
      );
      expect(sent.length).toBe(1);
      expect(live._state.getClockDriver()).toBe(0);
    });

    it("a node that exists before the offset is known is sent nothing until then", async () => {
      create({ syncBuffer: 1000 });
      begin();
      const post = vi.fn();
      live._audioNode = { port: { postMessage: post } };

      live._applySyncModeParams();
      expect(post).not.toHaveBeenCalled();

      live._onSyncModeParams({ playerTimeMs: 5000, serverTimeMs: 0 });
      live._initSyncModeParams({ chunkType: "key", showTime: 0, pts: 0 });
      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith({
        type: "sync-mode-params",
        ptsOffsetMs: live._syncModeParams.ptsOffsetMs,
      });
      live._audioNode = null;
    });

    it("a node created later still gets the offset, once", async () => {
      create({ syncBuffer: 1000 });
      begin();
      live._onSyncModeParams({ playerTimeMs: 5000, serverTimeMs: 0 });
      live._initSyncModeParams({ chunkType: "key", showTime: 0, pts: 0 });
      expect(live._syncModeParams.applied).toBeFalsy();

      const post = vi.fn();
      live._audioNode = { port: { postMessage: post } };
      live._applySyncModeParams();
      live._applySyncModeParams();

      expect(post).toHaveBeenCalledTimes(1);
      expect(post).toHaveBeenCalledWith({
        type: "sync-mode-params",
        ptsOffsetMs: live._syncModeParams.ptsOffsetMs,
      });
      live._audioNode = null;
    });
  });

  describe("what does not change", () => {
    it("audio still expected and no worklet: video waits", () => {
      create();

      begin();
      const mainTick = vi.spyOn(live._latencyCtrl, "incCurrentVideoTime");
      tick();

      expect(live._noAudio).toBeFalsy();
      expect(mainTick).not.toHaveBeenCalled();
      expect(position()).toBe(0);
    });

    it("an audio header update stalls video until the next audio frame fails again", async () => {
      FakeAudioContext.worklet = false;
      create();
      await live._initAudioProcessor(48000, 2);
      begin();
      tick();
      const p = position();
      expect(p).toBeGreaterThan(0);

      live._stopAudio(); // what a new audio header does in no-audio state
      tick();
      expect(position()).toBe(p);

      await live._initAudioProcessor(48000, 2);
      tick();
      expect(position()).toBeGreaterThan(p);
    });

    it("videoOnly with a working worklet: the idle node still gets the clock", async () => {
      FakeAudioContext.initialState = "running";
      create({ videoOnly: true });

      await live._startNoAudioMode();
      expect(nodes).toHaveLength(1);
      begin();
      nodes[0].reportAlive();
      expect(live._state.getClockDriver()).toBe(nodes[0].clockId);

      const mainTick = vi.spyOn(live._latencyCtrl, "incCurrentVideoTime");
      tick(1);
      expect(mainTick).not.toHaveBeenCalled();
    });

    it("audio only and no worklet: nothing moves and nothing throws", async () => {
      FakeAudioContext.worklet = false;
      create({ audioOnly: true });

      await live._initAudioProcessor(48000, 2);
      begin();

      expect(() => tick()).not.toThrow();
      expect(position()).toBe(0);
      expect(requestAnimationFrame).not.toHaveBeenCalled();
    });

    it("after a reset the loop waits again", async () => {
      FakeAudioContext.worklet = false;
      create();
      await live._initAudioProcessor(48000, 2);
      begin();
      tick();
      expect(position()).toBeGreaterThan(0);

      live._resetPlayback();
      expect(live._playbackStartTsUs).toBe(0);
      // audio is expected again, so a new playback start alone is not enough
      expect(live._noAudio).toBeFalsy();
      begin();
      const mainTick = vi.spyOn(live._latencyCtrl, "incCurrentVideoTime");
      tick();

      expect(mainTick).not.toHaveBeenCalled();
    });
  });
});
