import { multiInstanceService } from "@/shared/service";
import { LoggersFactory } from "@/shared/logger";

class AudioContextProvider {
  constructor(instName) {
    this._instName = instName;
    this._logger = LoggersFactory.create(instName, "AudioContextProvider");
    this._stateListeners = new Set();
  }

  init(sampleRate) {
    // iOS mutes Web Audio in silent mode unless the session is declared as media playback
    if ("audioSession" in navigator) {
      navigator.audioSession.type = "playback";
    }

    if (
      this._audioCtx?.state === "closed" ||
      this._audioCtx?.sampleRate !== sampleRate
    ) {
      this.close();
    }

    if (this._audioCtx) {
      if (this.isSuspended()) {
        this._logger.debug("Trying to resume suspended audio context");
        this._audioCtx.resume();
      }
      return;
    }

    let AudioCtxClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtxClass) {
      this._logger.error("Can't initialize AudioContext!");
      return false;
    }

    const ctx = new AudioCtxClass({
      sampleRate: sampleRate || 48000,
      latencyHint: "interactive",
    });
    this._audioCtx = ctx;

    // The handler follows the context for its whole life, whatever its initial state
    ctx.onstatechange = () => this._onCtxStateChange(ctx);
    if (ctx.state === "suspended") {
      this._logger.debug("Audio context is created, but it's suspended");
    }
  }

  _onCtxStateChange(ctx) {
    this._logger.debug(`onstatechange state=${ctx.state}`);

    for (const cb of [...this._stateListeners]) {
      cb(ctx);
    }
  }

  close() {
    if (!this._audioCtx) return;

    const ctx = this._audioCtx;
    this._audioCtx = undefined;
    ctx.onstatechange = undefined;
    if (ctx.state !== "closed") {
      ctx.close().catch((err) => {
        this._logger.error("Failed to close audio context", err);
      });
    }
  }

  destroy() {
    this.close();
    this._stateListeners.clear();
  }

  // Calls cb(ctx) on every state change of the current context; survives
  // close() (applies to the next context), dropped by destroy()
  onStateChange(cb) {
    this._stateListeners.add(cb);
    return () => {
      this._stateListeners.delete(cb);
    };
  }

  isRunning() {
    return this._audioCtx?.state === "running";
  }

  isSuspended() {
    return this._audioCtx?.state === "suspended";
  }

  setChannelCount(val) {
    if (!this._audioCtx) return;

    let maxCount = this._audioCtx.destination.maxChannelCount;
    if (maxCount < val && maxCount > 0) val = maxCount;
    this._audioCtx.destination.channelCount = val;
    this._logger.debug(`setChannelCount ${val}, max channel count ${maxCount}`);
  }

  get() {
    return this._audioCtx;
  }
}

AudioContextProvider = multiInstanceService(AudioContextProvider);
export { AudioContextProvider };
