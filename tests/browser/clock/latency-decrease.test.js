import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { userEvent } from "vitest/browser";
import Nimio from "@/nimio";
import { isSharedArrayBufferSupported } from "@/shared/shared-buffer";

// A lowered latency must move the playback position once. The live engine
// and the audio worklet each hold a latency controller on the same shared
// position; before the fix both moved it.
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

describe("a lowered latency moves the playback position once", () => {
  beforeEach(async () => {
    container = document.createElement("div");
    container.style.cssText = "width:640px;height:360px";
    document.body.appendChild(container);
    player = new Nimio({
      instanceName: `latency-decrease-${++instCounter}`,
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

  // Keep last: it clicks.
  it("running context: the position moves by the difference, not twice", async ({
    skip,
  }) => {
    feed = feedVideo(LATENCY_MS + 100);
    const plays = await resumeByClick(live._audioContext);
    skip(
      !plays,
      "the audio context does not play after a click: no usable audio output on this machine",
    );
    // the worklet plays: the position advances on its own
    await expect.poll(() => live._state.getCurrentTsSmp()).toBeGreaterThan(0);
    // In its first 1.5 s of playback the controller seeks to the target
    // latency on its own; past that window only the requested seek can move
    // the position by the difference.
    await wait(1700);
    const before = live._state.getCurrentTsSmp();
    const movedMs = () => (live._state.getCurrentTsSmp() - before) / SMP_PER_MS;

    player.setParameters({ latency: LOWER_MS });
    // the worklet applies the seek on its next audio block; the poll allows
    // for a machine on which audio processing stalls for a moment
    await expect
      .poll(movedMs, { timeout: 3000, interval: 20 })
      .toBeGreaterThanOrEqual(LATENCY_MS - LOWER_MS);
    // time for a second move to show, were there one
    await wait(300);

    // the difference plus what played meanwhile; a second move would make
    // it twice the difference
    expect(movedMs()).toBeLessThan(2 * (LATENCY_MS - LOWER_MS) - 100);
  });
});
