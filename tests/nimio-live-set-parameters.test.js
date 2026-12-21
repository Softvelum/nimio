import { describe, it, expect, vi, beforeEach } from "vitest";
import { NimioLive } from "@/nimio-live";

// The start-up configuration raises a latency below 100 ms to 100 ms.
// setParameters() has to do the same: with less than about 50 ms the start
// level is below the underrun level, the main-thread clock keeps moving
// while the render loop waits for data, and no frame is drawn any more.
describe("NimioLive.setParameters(): the minimum latency", () => {
  let live;

  beforeEach(() => {
    live = Object.create(NimioLive.prototype);
    live._logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    live._config = { latency: 3000, latencyTolerance: 0, syncBuffer: 0 };
    live._updateLatencyParams = vi.fn();
  });

  it.each([10, 99, 1, "40"])("latency %s is raised to 100 ms", (value) => {
    live.setParameters({ latency: value });

    expect(live._config.latency).toBe(100);
    expect(live._updateLatencyParams).toHaveBeenCalledTimes(1);
    expect(live._updateLatencyParams.mock.calls[0][0].latency).toBe(100);
    expect(live._logger.warn).toHaveBeenCalledTimes(1);
  });

  // 0 means "keep the current latency", as in goto() and attach(). Raised to
  // the minimum it would be a latency decrease the caller did not ask for,
  // and a decrease moves the clock, even before playback starts.
  describe("latency 0", () => {
    it.each([0, "0", -0, 0.4])("%s changes nothing", (value) => {
      live.setParameters({ latency: value });

      expect(live._config.latency).toBe(3000);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
      expect(live._logger.warn).toHaveBeenCalledTimes(1);
      expect(live._logger.error).not.toHaveBeenCalled();
    });

    it("a tolerance in the same call is still applied", () => {
      live.setParameters({ latency: 0, latencyTolerance: 3500 });

      expect(live._config.latency).toBe(3000);
      expect(live._config.latencyTolerance).toBe(3500);
      const update = live._updateLatencyParams.mock.calls[0][0];
      expect(update.latency).toBeUndefined();
      expect(update.latencyTolerance).toBe(3500);
    });
  });

  it.each([100, 101, 2000])("latency %s is taken as given", (value) => {
    live.setParameters({ latency: value });

    expect(live._config.latency).toBe(value);
    expect(live._updateLatencyParams.mock.calls[0][0].latency).toBe(value);
    expect(live._logger.warn).not.toHaveBeenCalled();
  });

  it("a value below the minimum while already at the minimum changes nothing", () => {
    live._config.latency = 100;

    live.setParameters({ latency: 10 });

    expect(live._config.latency).toBe(100);
    expect(live._updateLatencyParams).not.toHaveBeenCalled();
  });

  it("a tolerance given with a raised latency is kept above the raised value", () => {
    live.setParameters({ latency: 10, latencyTolerance: 60 });

    expect(live._config.latency).toBe(100);
    expect(live._config.latencyTolerance).toBe(150);
  });

  it("goto() below the minimum goes to the minimum", () => {
    expect(live.goto(0.01)).toBe(true);

    expect(live._config.latency).toBe(100);
  });

  // goto() and attach() keep the distance between the latency and its
  // tolerance. The distance has to be added to the raised latency, not to
  // the value given.
  describe("goto() and attach() below the minimum", () => {
    const attachIdle = (latency) => {
      live._attachUI = vi.fn(() => {
        live._ui = { showStopped: vi.fn() };
      });
      return live.attach({}, { latency, idle: true });
    };
    // attach() also passes its own keys on, which are warned about as not
    // permitted, so only the warning about the raised value is counted
    const raisedWarnings = () =>
      live._logger.warn.mock.calls.filter(([msg]) =>
        msg.includes("can't be less than 100 ms"),
      );
    const moves = [
      ["goto()", (latency) => live.goto(latency)],
      ["attach()", attachIdle],
    ];

    it.each(moves)("%s keeps the tolerance distance", (_name, move) => {
      live._config.latencyTolerance = 3200;

      move(0.01);

      expect(live._config.latency).toBe(100);
      expect(live._config.latencyTolerance).toBe(300);
    });

    it.each(moves)("%s keeps a distance of at least 50 ms", (_name, move) => {
      live._config.latencyTolerance = 3020;

      move(0.01);

      expect(live._config.latency).toBe(100);
      expect(live._config.latencyTolerance).toBe(150);
    });

    it.each(moves)(
      "%s changes nothing when already at the minimum",
      (_name, move) => {
        live._config.latency = 100;
        live._config.latencyTolerance = 300;

        move(0.01);

        expect(live._config.latency).toBe(100);
        expect(live._config.latencyTolerance).toBe(300);
        expect(live._updateLatencyParams).not.toHaveBeenCalled();
      },
    );

    it("goto() reports no move when already at the minimum", () => {
      live._config.latency = 100;

      expect(live.goto(0.01)).toBe(false);
    });

    it.each(moves)("%s warns once about the raised value", (_name, move) => {
      move(0.01);

      expect(raisedWarnings()).toHaveLength(1);
    });

    it.each(moves)("%s at or above the minimum is unchanged", (_name, move) => {
      live._config.latencyTolerance = 3200;

      move(0.5);

      expect(live._config.latency).toBe(500);
      expect(live._config.latencyTolerance).toBe(700);
      expect(raisedWarnings()).toHaveLength(0);
    });

    it.each([0, undefined])(
      "attach() with latency %s leaves the latency alone",
      (latency) => {
        attachIdle(latency);

        expect(live._config.latency).toBe(3000);
        expect(live._updateLatencyParams).not.toHaveBeenCalled();
        expect(raisedWarnings()).toHaveLength(0);
      },
    );

    it("attach() without parameters leaves the latency alone", () => {
      live._attachUI = vi.fn();
      live._context = {};
      try {
        live.attach({});
      } catch (e) {
        // the rest of a full attach needs a whole engine
      }

      // the latency part of attach() was passed
      expect(live._attachUI).toHaveBeenCalledTimes(1);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
      expect(live._config.latency).toBe(3000);
      expect(raisedWarnings()).toHaveLength(0);
    });

    it("goto() with a negative value is still skipped", () => {
      live.goto(-1);

      expect(live._config.latency).toBe(3000);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
    });
  });

  // The tolerance is checked against the latency, so the latency of the
  // same call has to be applied first, whatever the order of the keys.
  describe("the order of the keys", () => {
    const bothOrders = (latency, latencyTolerance) => [
      ["latency first", { latency, latencyTolerance }],
      ["tolerance first", { latencyTolerance, latency }],
    ];

    it.each(bothOrders(10, 150))(
      "a raised latency with its tolerance, %s",
      (_name, params) => {
        live.setParameters(params);

        expect(live._config.latency).toBe(100);
        expect(live._config.latencyTolerance).toBe(150);
      },
    );

    it.each(bothOrders(500, 600))(
      "a lower latency with its tolerance, %s",
      (_name, params) => {
        live.setParameters(params);

        expect(live._config.latency).toBe(500);
        expect(live._config.latencyTolerance).toBe(600);
        expect(live._logger.warn).not.toHaveBeenCalled();
      },
    );

    it.each(bothOrders(5000, 5020))(
      "a tolerance too close to the new latency is moved away, %s",
      (_name, params) => {
        live.setParameters(params);

        expect(live._config.latency).toBe(5000);
        expect(live._config.latencyTolerance).toBe(5050);
      },
    );

    it.each(bothOrders(500, 600))(
      "both values are passed on in one update, %s",
      (_name, params) => {
        live.setParameters(params);

        expect(live._updateLatencyParams).toHaveBeenCalledTimes(1);
        expect(live._updateLatencyParams.mock.calls[0][0]).toMatchObject({
          prevLatency: 3000,
          latency: 500,
          latencyTolerance: 600,
        });
      },
    );
  });

  // The latency controller keeps the tolerance as a distance from the
  // latency, so a new latency needs the tolerance again, changed or not.
  describe("an unchanged tolerance with a new latency", () => {
    beforeEach(() => {
      live._config.latencyTolerance = 3200;
    });

    it.each([
      ["latency alone", { latency: 500 }],
      ["latency first", { latency: 500, latencyTolerance: 3200 }],
      ["tolerance first", { latencyTolerance: 3200, latency: 500 }],
    ])("is passed on with the latency, %s", (_name, params) => {
      live.setParameters(params);

      expect(live._config.latencyTolerance).toBe(3200);
      expect(live._updateLatencyParams).toHaveBeenCalledTimes(1);
      expect(live._updateLatencyParams.mock.calls[0][0]).toMatchObject({
        latency: 500,
        latencyTolerance: 3200,
      });
    });

    it("is not passed on when no tolerance is set", () => {
      live._config.latencyTolerance = 0;

      live.setParameters({ latency: 500 });

      const update = live._updateLatencyParams.mock.calls[0][0];
      expect(update.latency).toBe(500);
      expect(update.latencyTolerance).toBeUndefined();
    });

    it("causes no update when the latency is unchanged too", () => {
      live.setParameters({ latency: 3000, latencyTolerance: 3200 });

      expect(live._updateLatencyParams).not.toHaveBeenCalled();
    });

    it("a changed tolerance alone is still passed on without a latency", () => {
      live.setParameters({ latencyTolerance: 3500 });

      const update = live._updateLatencyParams.mock.calls[0][0];
      expect(update.latencyTolerance).toBe(3500);
      expect(update.latency).toBeUndefined();
    });
  });

  // A latency raised without a tolerance in the same call must not pass the
  // tolerance that is set: the same rule as for a tolerance given directly.
  describe("a latency raised to or above the tolerance that is set", () => {
    beforeEach(() => {
      live._config.latencyTolerance = 3200;
    });

    it.each([
      ["above the tolerance", 5000, 5050],
      ["equal to the tolerance", 3200, 3250],
      ["less than 50 ms below the tolerance", 3160, 3210],
    ])("%s: the tolerance is moved 50 ms above", (_name, latency, expected) => {
      live.setParameters({ latency });

      expect(live._config.latency).toBe(latency);
      expect(live._config.latencyTolerance).toBe(expected);
      expect(live._updateLatencyParams).toHaveBeenCalledTimes(1);
      expect(live._updateLatencyParams.mock.calls[0][0]).toMatchObject({
        latency,
        latencyTolerance: expected,
      });
      // the caller gave no tolerance, so there is nothing to warn about
      expect(live._logger.warn).not.toHaveBeenCalled();
    });

    it("raising the latency from the default configuration warns about nothing", () => {
      live._config.latency = 200;
      live._config.latencyTolerance = 250;

      live.setParameters({ latency: 1000 });

      expect(live._config.latencyTolerance).toBe(1050);
      expect(live._logger.warn).not.toHaveBeenCalled();
    });

    it("exactly 50 ms below the tolerance leaves it alone", () => {
      live.setParameters({ latency: 3150 });

      expect(live._config.latencyTolerance).toBe(3200);
      expect(live._logger.warn).not.toHaveBeenCalled();
    });

    it("the same value given again as the tolerance is moved too", () => {
      live.setParameters({ latency: 5000, latencyTolerance: 3200 });

      expect(live._config.latencyTolerance).toBe(5050);
      expect(live._logger.warn).toHaveBeenCalledTimes(1);
    });

    it("no tolerance set stays no tolerance", () => {
      live._config.latencyTolerance = 0;

      live.setParameters({ latency: 5000 });

      expect(live._config.latencyTolerance).toBe(0);
      expect(live._logger.warn).not.toHaveBeenCalled();
    });
  });

  it.each([-0.5, "-0.5", -0.001])(
    "a negative fraction %s is skipped as a latency",
    (value) => {
      live.setParameters({ latency: value });

      expect(live._config.latency).toBe(3000);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
      expect(live._logger.error).toHaveBeenCalledTimes(1);
    },
  );

  it("goto() with a negative fraction of a millisecond is skipped", () => {
    live._config.latencyTolerance = 3200;

    live.goto(-0.0005);

    expect(live._config.latencyTolerance).toBe(3200);
    expect(live._config.latency).toBe(3000);
    expect(live._updateLatencyParams).not.toHaveBeenCalled();
  });

  it.each([-0.5, "-0.5"])(
    "a negative fraction %s is skipped as a tolerance",
    (value) => {
      live._config.latencyTolerance = 3200;

      live.setParameters({ latencyTolerance: value });

      expect(live._config.latencyTolerance).toBe(3200);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
      expect(live._logger.error).toHaveBeenCalledTimes(1);
    },
  );

  // goto() computes a tolerance from the value given, so a value that is
  // not a latency must not get as far as setParameters().
  it.each([-0.0005, -0.1, -1, NaN, "abc"])(
    "goto(%s) changes neither the latency nor the tolerance",
    (value) => {
      live._config.latencyTolerance = 3200;

      expect(live.goto(value)).toBe(false);

      expect(live._config.latency).toBe(3000);
      expect(live._config.latencyTolerance).toBe(3200);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
    },
  );

  // parseInt() reads "-0x10" as -16 while parseFloat() reads it as -0, and
  // for -0.5 it is the other way round: both checks are needed.
  it.each(["-0x10", "-0x1", -16, "-16"])(
    "a negative value %s is skipped as a latency",
    (value) => {
      live.setParameters({ latency: value });

      expect(live._config.latency).toBe(3000);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
      expect(live._logger.error).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["-0x10", -16])(
    "a negative value %s is skipped as a tolerance",
    (value) => {
      live._config.latencyTolerance = 3200;

      live.setParameters({ latencyTolerance: value });

      expect(live._config.latencyTolerance).toBe(3200);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
      expect(live._logger.error).toHaveBeenCalledTimes(1);
    },
  );

  // A warning says that a value was adjusted, so there is none when the
  // call changes nothing.
  describe("no warning without an adjustment", () => {
    const attachIdle = (latency) => {
      live._attachUI = vi.fn(() => {
        live._ui = { showStopped: vi.fn() };
      });
      return live.attach({}, { latency, idle: true });
    };
    const raisedWarnings = () =>
      live._logger.warn.mock.calls.filter(([msg]) =>
        msg.includes("can't be less than 100 ms"),
      );
    const moves = [
      ["goto()", (latency) => live.goto(latency)],
      ["attach()", attachIdle],
    ];

    it.each(moves)("%s already at the minimum", (_name, move) => {
      live._config.latency = 100;

      move(0.01);

      expect(raisedWarnings()).toHaveLength(0);
    });

    it.each(moves)("%s with buffer synchronization", (_name, move) => {
      live._config.syncBuffer = 500;

      move(0.01);

      expect(live._config.latency).toBe(3000);
      expect(raisedWarnings()).toHaveLength(0);
    });

    it("goto() on a destroyed player", () => {
      live._destroyed = true;

      live.goto(0.01);

      expect(live._config.latency).toBe(3000);
      expect(raisedWarnings()).toHaveLength(0);
    });
  });

  it("goto(Infinity) changes nothing and reports no move", () => {
    live._config.latencyTolerance = 3200;

    expect(live.goto(Infinity)).toBe(false);

    expect(live._config.latency).toBe(3000);
    expect(live._config.latencyTolerance).toBe(3200);
    expect(live._logger.error).not.toHaveBeenCalled();
  });

  describe("gaps found by mutation testing", () => {
    const attachIdle = (latency) => {
      live._attachUI = vi.fn(() => {
        live._ui = { showStopped: vi.fn() };
      });
      return live.attach({}, { latency, idle: true });
    };

    beforeEach(() => {
      live._config.latencyTolerance = 3200;
    });

    it("a latency raised to the minimum carries the unchanged tolerance", () => {
      live.setParameters({ latency: 10 });

      expect(live._updateLatencyParams.mock.calls[0][0]).toMatchObject({
        latency: 100,
        latencyTolerance: 3200,
      });
    });

    it("a call without a latency leaves a close tolerance from the start-up alone", () => {
      live._config.latency = 100;
      live._config.latencyTolerance = 125;

      live.setParameters({ foo: 1 });

      expect(live._config.latencyTolerance).toBe(125);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
    });

    // The engine treats 0 as "no tolerance set". The latency controller
    // ignores a 0 and keeps its last distance: known, not changed here.
    it("tolerance 0 is stored and passed on as given", () => {
      live.setParameters({ latencyTolerance: 0 });

      expect(live._config.latencyTolerance).toBe(0);
      expect(live._updateLatencyParams).toHaveBeenCalledTimes(1);
      expect(live._updateLatencyParams.mock.calls[0][0].latencyTolerance).toBe(
        0,
      );
      expect(live._logger.warn).not.toHaveBeenCalled();
    });

    it("tolerance 0 stays 0 with a new latency", () => {
      live._config.latencyTolerance = 0;

      live.setParameters({ latency: 5000 });

      expect(live._config.latencyTolerance).toBe(0);
    });

    it("a non-numeric tolerance is skipped", () => {
      live.setParameters({ latencyTolerance: "abc" });

      expect(live._config.latencyTolerance).toBe(3200);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
      expect(live._logger.error).toHaveBeenCalledTimes(1);
    });

    it('goto("0") changes nothing and reports no move', () => {
      expect(live.goto("0")).toBe(false);

      expect(live._config.latency).toBe(3000);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
    });

    it("attach() with less than a millisecond goes to the minimum", () => {
      attachIdle(0.0005);

      expect(live._config.latency).toBe(100);
      expect(live._config.latencyTolerance).toBe(300);
    });

    it("attach() at the minimum leaves a close tolerance alone", () => {
      live._config.latency = 100;
      live._config.latencyTolerance = 125;

      attachIdle(0.01);

      expect(live._config.latencyTolerance).toBe(125);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
    });

    it("goto() at the minimum leaves a close tolerance alone", () => {
      live._config.latency = 100;
      live._config.latencyTolerance = 125;

      live.goto(0.01);

      expect(live._config.latencyTolerance).toBe(125);
      expect(live._updateLatencyParams).not.toHaveBeenCalled();
    });

    it("the tolerance warning names the adjusted value", () => {
      live.setParameters({ latency: 5000, latencyTolerance: 3200 });

      expect(live._logger.warn.mock.calls[0][0]).toMatch(/to 5050$/);
    });

    it("the latency warning names the minimum", () => {
      live.setParameters({ latency: 10 });

      expect(live._logger.warn.mock.calls[0][0]).toMatch(
        /adjusting latency to 100$/,
      );
    });
  });

  it("a negative or non-numeric latency is still skipped", () => {
    live.setParameters({ latency: -5 });
    live.setParameters({ latency: "abc" });

    expect(live._config.latency).toBe(3000);
    expect(live._updateLatencyParams).not.toHaveBeenCalled();
    expect(live._logger.error).toHaveBeenCalledTimes(2);
  });
});
