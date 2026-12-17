// The provider reports the real state of its context. These are the places
// outside the clock hand-over that read it: each must resume only a context
// that is suspended, and treat only a running context as running.
import "./mocks/logger-mock.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AudioContextProvider } from "@/audio/context-provider";
import { AudioController } from "@/audio/controller";
import { NimioLive } from "@/nimio-live";
import { releaseInstances } from "@/shared/service";

let created;

class FakeAudioContext {
  constructor(opts) {
    this.sampleRate = opts.sampleRate;
    this.state = "running";
    this.currentTime = 0;
    this.destination = { maxChannelCount: 2, channelCount: 2 };
    this.close = vi.fn(() => {
      this.state = "closed";
      return Promise.resolve();
    });
    this.resume = vi.fn(() => Promise.resolve());
    created.push(this);
  }
}

const setState = (ctx, state) => {
  ctx.state = state;
  ctx.onstatechange?.();
};

let seq = 0;
let instName;
let provider;

beforeEach(() => {
  created = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  instName = `gap-${++seq}`;
  provider = AudioContextProvider.getInstance(instName);
});

afterEach(() => {
  vi.unstubAllGlobals();
  releaseInstances(instName);
});

// Connecting a node resumes a suspended context, and the player does not
// resume an interrupted one.
describe("AudioController.connectSource() and the real context state", () => {
  const connect = () => {
    provider.init(48000);
    const ctrl = AudioController.getInstance(instName);
    // the graph itself is not under test
    ctrl._audioGraphCtrl = {
      canAcceptNode: () => true,
      setSource: () => true,
    };
    return { ctrl, ctx: created[0] };
  };

  it("resumes a context suspended after it had run", () => {
    const { ctrl, ctx } = connect();
    setState(ctx, "suspended");

    ctrl.connectSource({}, 2);

    expect(ctx.resume).toHaveBeenCalledTimes(1);
  });

  it.each(["running", "interrupted"])(
    "does not resume a context that is %s",
    (state) => {
      const { ctrl, ctx } = connect();
      setState(ctx, state);

      ctrl.connectSource({}, 2);

      expect(ctx.resume).not.toHaveBeenCalled();
    },
  );
});

// play() after a pause resumes a suspended context and leaves an
// interrupted one alone.
describe("NimioLive.play() after a pause and the real context state", () => {
  const pausedEngine = () => {
    provider.init(48000);
    const live = Object.create(NimioLive.prototype);
    const flags = { paused: true, playing: false };
    live._logger = { error: vi.fn(), debug: vi.fn(), warn: vi.fn() };
    live._state = {
      start: () => {
        flags.playing = true;
      },
      isPlaying: () => flags.playing,
      isPaused: () => flags.paused,
      isStopped: () => false,
    };
    live._playGen = 0;
    live._latencyCtrl = { start: vi.fn() };
    live._isAutoAbr = () => false;
    live._cancelPauseTimeout = vi.fn();
    live._eventBus = { emit: vi.fn() };
    live._reconnect = { stop: vi.fn() };
    live._audioCtxProvider = provider;
    return { live, ctx: created[0] };
  };

  it("resumes a context suspended after it had run", () => {
    const { live, ctx } = pausedEngine();
    setState(ctx, "suspended");

    live.play();

    expect(ctx.resume).toHaveBeenCalledTimes(1);
  });

  it.each(["running", "interrupted"])(
    "does not resume a context that is %s",
    (state) => {
      const { live, ctx } = pausedEngine();
      setState(ctx, state);

      live.play();

      expect(ctx.resume).not.toHaveBeenCalled();
    },
  );
});

// A start that buffers 500 ms of video before any audio header starts the
// idle worklet only on a context that really runs.
describe("NimioLive video-first start and the real context state", () => {
  const engine = () => {
    const live = Object.create(NimioLive.prototype);
    live._playbackStartTsUs = 0;
    live._firstVideoFrameTsUs = 0;
    live._firstAudioFrameTsUs = 0;
    live._noAudio = false;
    live._audioContext = null;
    live._audioBuffer = null;
    live._videoBuffer = { getTimeCapacity: () => 0.5 };
    live._setPlaybackStartTs = vi.fn();
    live._startNoAudioMode = vi.fn();
    live._audioCtxProvider = provider;
    return live;
  };

  it("starts the idle worklet on a running context", async () => {
    provider.init(48000);
    const live = engine();

    await live._onVideoStartTsNotSet({ timestamp: 1000 });

    expect(live._startNoAudioMode).toHaveBeenCalledTimes(1);
  });

  it.each(["suspended", "interrupted", "closed"])(
    "does not start the idle worklet on a context that is %s",
    async (state) => {
      provider.init(48000);
      setState(created[0], state);
      const live = engine();

      await live._onVideoStartTsNotSet({ timestamp: 1000 });

      expect(live._startNoAudioMode).not.toHaveBeenCalled();
    },
  );

  it("does not start the idle worklet without a context", async () => {
    const live = engine();

    await live._onVideoStartTsNotSet({ timestamp: 1000 });

    expect(live._startNoAudioMode).not.toHaveBeenCalled();
  });
});
