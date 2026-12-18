import { describe, it, expect, vi } from "vitest";
import { NimioLive } from "@/nimio-live";

const NODE = 3;

// Minimal live engine: only what _updateLatencyParams() touches. `driver` is
// the shared state's clock driver: 0 for the main thread, else a node id.
function createEngine({ node, driver }) {
  const live = Object.create(NimioLive.prototype);
  live._audioNode = node ? { port: { postMessage: vi.fn() } } : null;
  live._audioNodeId = node ? NODE : 0;
  live._state = { getClockDriver: () => driver };
  live._latencyCtrl = { setParams: vi.fn() };
  return live;
}

const PARAMS = { latency: 1000, prevLatency: 3000, count: 1 };

// The engine's latency controller and the worklet's one share the playback
// position: exactly one of them may move it when the latency is lowered. It
// is the one the shared state names as the clock's driver.
describe("NimioLive._updateLatencyParams()", () => {
  it("the node drives the clock: the worklet seeks, the engine does not", () => {
    const live = createEngine({ node: true, driver: NODE });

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

  it("the main thread drives and a node exists: the engine seeks, the worklet does not", () => {
    const live = createEngine({ node: true, driver: 0 });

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

  // The engine's controller is told to seek and drops it, because it is not
  // the driver either: a dropped seek is safe, a double one is not.
  it("a node that is no longer the current one drives: the current worklet does not seek", () => {
    const live = createEngine({ node: true, driver: NODE - 1 });

    live._updateLatencyParams(PARAMS);

    expect(live._audioNode.port.postMessage).toHaveBeenCalledWith({
      type: "latency-params",
      data: { ...PARAMS, seek: false },
    });
  });

  it("no node: the engine seeks", () => {
    const live = createEngine({ node: false, driver: 0 });

    live._updateLatencyParams(PARAMS);

    expect(live._latencyCtrl.setParams).toHaveBeenCalledTimes(1);
    expect(live._latencyCtrl.setParams).toHaveBeenCalledWith({
      ...PARAMS,
      seek: true,
    });
  });

  it("does not change the caller's object", () => {
    const live = createEngine({ node: true, driver: NODE });
    const params = { ...PARAMS };

    live._updateLatencyParams(params);

    expect(params).toEqual(PARAMS);
  });
});
