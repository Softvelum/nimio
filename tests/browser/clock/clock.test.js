import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { userEvent } from "vitest/browser";
import Nimio from "@/nimio";
import { isSharedArrayBufferSupported } from "@/shared/shared-buffer";

// The playback clock on a real AudioContext and AudioWorklet. The live
// engine and the audio worklet each hold a latency controller on the same
// shared position:
// - one of them drives the clock at a time: the main thread until the
//   worklet processes audio, the worklet from then on;
// - a lowered latency moves the position once.
//
// Runs on a real AudioContext and AudioWorklet, without a stream: the test
// stands in for the decoders by publishing the newest video timestamp.
//
// Order matters in this file. Vitest reuses one page for several test files,
// and a click leaves that page with user activation for good: every
// AudioContext created afterwards starts running. So the tests that need a
// context blocked by the autoplay policy come first, the only click of the
// browser suite is in the last test, and no other browser test file may
// click.

const SMP_PER_MS = 48; // 48 kHz
const START_US = 1_000_000;
const LATENCY_MS = 3000;
const LOWER_MS = 1000;

let instCounter = 0;
let player, container, live, feed;

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Keeps a little more than the target latency buffered ahead of real time,
// as a live stream does, so the worklet neither waits for data nor steers.
function feedVideo(bufferedMs) {
  const t0 = performance.now();
  const push = () =>
    live._state.setVideoLatestTsUs(
      START_US + (bufferedMs + performance.now() - t0) * 1000,
    );
  push();
  return setInterval(push, 10);
}

// The engine's render loop, which moves the clock while the main thread
// drives it. The tests have no stream, so nothing starts it for them.
function startRenderLoop() {
  live._playbackStartTsUs = START_US;
  live._renderVideoFrame(live._playGen);
}

// Played milliseconds per millisecond of the reference clock over the given
// time. The reference is the wall clock while the main thread drives. For a
// worklet it is its audio context's clock: a context stalls for some tens
// of milliseconds after a resume, and that is the audio device's doing.
async function measureRate(ms, ctx = null) {
  const refMs = () => (ctx ? ctx.currentTime * 1000 : performance.now());
  const smp0 = live._state.getCurrentTsSmp();
  const t0 = refMs();
  await wait(ms);
  const playedMs = (live._state.getCurrentTsSmp() - smp0) / SMP_PER_MS;
  return playedMs / (refMs() - t0);
}

// Resumes the context from a real click and reports whether its clock then
// advances. The click itself must arrive with user activation, or the test
// fails. A context that still does not play means the machine has no usable
// audio output (a sandbox, a runner without a sound device): Chromium then
// puts the context back to "suspended" and the worklet never runs.
async function resumeByClick(ctx) {
  const button = document.body.appendChild(document.createElement("button"));
  button.textContent = "resume";
  let activated = null;
  button.onclick = () => {
    activated = navigator.userActivation.isActive;
    ctx.resume();
  };
  try {
    await userEvent.click(button);
    expect(activated).toBe(true);
  } finally {
    button.remove();
  }
  const t0 = ctx.currentTime;
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    if (ctx.state === "running" && ctx.currentTime > t0) return true;
    await wait(50);
  }
  return false;
}

// Proves the run's configuration before the tests below rely on it.
describe("browser test environment", () => {
  // Shared memory needs cross-origin isolation (NIMIO_ISOLATED=1); without
  // it the player mirrors its state through a MessagePort.
  it("the state mode matches the run", () => {
    expect(globalThis.crossOriginIsolated).toBe(__NIMIO_ISOLATED__);
    expect(isSharedArrayBufferSupported()).toBe(__NIMIO_ISOLATED__);
  });

  it("an audio context starts suspended", async () => {
    const ctx = new AudioContext();
    try {
      expect(ctx.state).toBe("suspended");
    } finally {
      await ctx.close();
    }
  });
});

describe("one clock driver; a lowered latency moves the position once", () => {
  beforeEach(async () => {
    container = document.createElement("div");
    container.style.cssText = "width:640px;height:360px";
    document.body.appendChild(container);
    player = new Nimio({
      instanceName: `clock-${++instCounter}`,
      container,
      streamUrl: "wss://127.0.0.1:1/live/stream",
      autoplay: false,
      latency: LATENCY_MS,
    });
    live = player._livePlayer;

    // what a started playback has in place before the first frame is shown
    live._state.start();
    live._state.setPlaybackStartTsUs(START_US);
    // a stream without audio: the idle worklet node comes with audio switched
    // off, so the buffer is what the video feed below publishes
    await live._startNoAudioMode();
    expect(live._audioNode).toBeTruthy();
  });

  afterEach(() => {
    clearInterval(feed);
    player.destroy();
    container.remove();
  });

  it("suspended context: the position moves by exactly the difference", async () => {
    feed = feedVideo(LATENCY_MS + 100);
    expect(live._audioContext.state).toBe("suspended");
    const before = live._state.getCurrentTsSmp();

    player.setParameters({ latency: LOWER_MS });
    await wait(300);

    expect(live._state.getCurrentTsSmp() - before).toBe(
      (LATENCY_MS - LOWER_MS) * SMP_PER_MS,
    );
  });

  it("blocked context: the main thread drives the clock", async () => {
    feed = feedVideo(LATENCY_MS + 100);
    startRenderLoop();

    await expect.poll(() => live._state.getCurrentTsSmp()).toBeGreaterThan(0);
    const rate = await measureRate(1000);

    expect(live._audioContext.state).toBe("suspended");
    expect(live._state.getClockDriver()).toBe(0);
    expect(rate).toBeGreaterThan(0.8);
    expect(rate).toBeLessThan(1.2);
  });

  // Keep last: it clicks.
  it("after a gesture the worklet takes the clock; a lowered latency moves the position once; a replaced node takes the clock", async ({
    skip,
  }) => {
    feed = feedVideo(LATENCY_MS + 100);
    startRenderLoop();
    // the main thread drives while the context is blocked
    await expect.poll(() => live._state.getCurrentTsSmp()).toBeGreaterThan(0);
    expect(live._state.getClockDriver()).toBe(0);

    const plays = await resumeByClick(live._audioContext);
    skip(
      !plays,
      "the audio context does not play after a click: no usable audio output on this machine",
    );
    // the worklet reported alive and its context runs: it gets the clock
    await expect
      .poll(() => live._state.getClockDriver())
      .toBe(live._audioNodeId);
    expect(live._audioNodeId).toBeGreaterThan(0);
    // one driver: the clock runs at playback speed, not at twice that, which
    // it would if the render loop kept adding its own time
    const rate = await measureRate(1000, live._audioContext);
    expect(rate).toBeGreaterThan(0.8);
    expect(rate).toBeLessThan(1.2);

    // In its first 1.5 s as the driver the controller may seek to the target
    // latency on its own; past that window only the requested seek can move
    // the position by the difference.
    await wait(700);
    const before = live._state.getCurrentTsSmp();
    const t0 = performance.now();
    const movedMs = () => (live._state.getCurrentTsSmp() - before) / SMP_PER_MS;
    // what the position gained beyond playing: playback alone gains about
    // nothing here, a seek gains the difference at once
    const jumpedMs = () => movedMs() - (performance.now() - t0);

    player.setParameters({ latency: LOWER_MS });
    // the worklet applies the seek on its next audio block; the poll allows
    // for a machine on which audio processing stalls for a moment
    await expect
      .poll(jumpedMs, { timeout: 3000, interval: 20 })
      .toBeGreaterThan(LATENCY_MS - LOWER_MS - 300);
    // time for a second move to show, were there one
    await wait(300);
    expect(jumpedMs()).toBeLessThan(LATENCY_MS - LOWER_MS + 300);

    // The node that drives is dropped and replaced, as when a stream's audio
    // arrives after playback started without it. The main thread drives in
    // between and the new node must get the clock: were the old node still
    // named as the driver, the clock would stop for good.
    const droppedNode = live._audioNodeId;
    live._stopAudio();
    expect(live._state.getClockDriver()).toBe(0);
    await live._startNoAudioMode();
    await expect
      .poll(() => live._state.getClockDriver())
      .toBe(live._audioNodeId);
    expect(live._audioNodeId).not.toBe(droppedNode);
    const rateAfter = await measureRate(1000, live._audioContext);
    expect(rateAfter).toBeGreaterThan(0.8);
    expect(rateAfter).toBeLessThan(1.2);

    // A stop gives the clock back to the main thread and makes the next
    // playback wait for data again.
    expect(live._state.isWaitingForData()).toBe(false);
    player.stop();
    expect(live._state.getClockDriver()).toBe(0);
    expect(live._state.isWaitingForData()).toBe(true);
  });
});
