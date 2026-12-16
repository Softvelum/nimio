import { describe, it, expect, vi } from "vitest";
import { NimioLive } from "@/nimio-live";

// Minimal live engine: only what _updateLatencyParams() touches.
function createEngine({ node, suspended }) {
  const live = Object.create(NimioLive.prototype);
  live._audioNode = node ? { port: { postMessage: vi.fn() } } : null;
  live._audioCtxProvider = { isSuspended: () => suspended };
  live._latencyCtrl = { setParams: vi.fn() };
  return live;
}

const PARAMS = { latency: 1000, prevLatency: 3000, count: 1 };

// The engine's latency controller and the worklet's one share the playback
// position: exactly one of them may move it when the latency is lowered.
describe("NimioLive._updateLatencyParams()", () => {
  it("node exists and the context runs: the worklet seeks, the engine does not", () => {
    const live = createEngine({ node: true, suspended: false });

    live._updateLatencyParams(PARAMS);

    expect(live._audioNode.port.postMessage).toHaveBeenCalledTimes(1);
    expect(live._audioNode.port.postMessage).toHaveBeenCalledWith({
      type: "latency-params",
      data: { ...PARAMS, seek: true },
    });
    expect(live._latencyCtrl.setParams).toHaveBeenCalledTimes(1);
    expect(live._latencyCtrl.setParams).toHaveBeenCalledWith({
      ...PARAMS,
      seek: false,
    });
  });

  it("node exists and the context is suspended: the engine seeks, the worklet does not", () => {
    const live = createEngine({ node: true, suspended: true });

    live._updateLatencyParams(PARAMS);

    expect(live._audioNode.port.postMessage).toHaveBeenCalledWith({
      type: "latency-params",
      data: { ...PARAMS, seek: false },
    });
    expect(live._latencyCtrl.setParams).toHaveBeenCalledWith({
      ...PARAMS,
      seek: true,
    });
  });

  it("no node: the engine seeks", () => {
    const live = createEngine({ node: false, suspended: false });

    live._updateLatencyParams(PARAMS);

    expect(live._latencyCtrl.setParams).toHaveBeenCalledTimes(1);
    expect(live._latencyCtrl.setParams).toHaveBeenCalledWith({
      ...PARAMS,
      seek: true,
    });
  });

  it("does not change the caller's object", () => {
    const live = createEngine({ node: true, suspended: false });
    const params = { ...PARAMS };

    live._updateLatencyParams(params);

    expect(params).toEqual(PARAMS);
  });
});
