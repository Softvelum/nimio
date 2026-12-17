import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AudioContextProvider } from "@/audio/context-provider";
import { AudioVolumeController } from "@/audio/volume-controller";
import { releaseInstances } from "@/shared/service";

// A volume change is a resume point: it resumes a context that is suspended
// at that moment, whatever its state was when the controller was initialised.
let created;

class FakeAudioContext {
  constructor(opts) {
    this.sampleRate = opts.sampleRate;
    this.state = FakeAudioContext.initialState;
    this.currentTime = 0;
    this.destination = { maxChannelCount: 2, channelCount: 2 };
    this.close = vi.fn(() => {
      this.state = "closed";
      return Promise.resolve();
    });
    this.resume = vi.fn();
    this.createGain = vi.fn(() => ({
      context: this,
      gain: { value: 1, setValueAtTime: vi.fn() },
    }));
    created.push(this);
  }
}

describe("AudioVolumeController and a suspended context", () => {
  let name = 0;
  let instName;
  let provider;
  let volume;

  const setState = (ctx, state) => {
    ctx.state = state;
    ctx.onstatechange?.();
  };

  const start = (initialState) => {
    FakeAudioContext.initialState = initialState;
    provider.init(48000);
    volume.init("vol-id", false);
    return created[0];
  };

  beforeEach(() => {
    created = [];
    vi.stubGlobal("AudioContext", FakeAudioContext);
    instName = `avc-${++name}`;
    provider = AudioContextProvider.getInstance(instName);
    volume = AudioVolumeController.getInstance(instName);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    releaseInstances(instName);
  });

  it.each([
    ["setVolume()", (v) => v.setVolume(50)],
    ["mute()", (v) => v.mute()],
    ["unmute()", (v) => v.unmute()],
  ])("%s resumes a context suspended after it had run", (_, change) => {
    const ctx = start("running");
    setState(ctx, "suspended");

    change(volume);

    expect(ctx.resume).toHaveBeenCalledTimes(1);
  });

  it("resumes a context that was suspended when audio was initialised", () => {
    const ctx = start("suspended");

    volume.setVolume(50);

    expect(ctx.resume).toHaveBeenCalledTimes(1);
  });

  it("does not resume a context that runs again", () => {
    const ctx = start("suspended");
    setState(ctx, "running");

    volume.setVolume(50);

    expect(ctx.resume).not.toHaveBeenCalled();
  });

  it("does not resume a running context", () => {
    const ctx = start("running");

    volume.setVolume(50);

    expect(ctx.resume).not.toHaveBeenCalled();
  });

  it("does not resume an interrupted context", () => {
    const ctx = start("running");
    setState(ctx, "interrupted");

    volume.setVolume(50);

    expect(ctx.resume).not.toHaveBeenCalled();
  });

  it("reads the state anew at every change", () => {
    const ctx = start("running");

    volume.setVolume(40);
    expect(ctx.resume).toHaveBeenCalledTimes(0);
    setState(ctx, "suspended");
    volume.setVolume(50);
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    setState(ctx, "running");
    volume.setVolume(60);
    expect(ctx.resume).toHaveBeenCalledTimes(1);
  });

  it("reads its own context, not one the provider created later", () => {
    const ctx = start("running");
    FakeAudioContext.initialState = "suspended";
    provider.init(44100); // closes the old context, creates a suspended one

    volume.setVolume(50);

    expect(ctx.resume).not.toHaveBeenCalled();
  });
});
