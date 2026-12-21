import { STATE, IDX } from "./shared/values";
import { isSharedBuffer } from "./shared/shared-buffer";

const U32POWER = 0x0100000000;

export class StateManager {
  /**
   * @param {SharedArrayBuffer|ArrayBuffer} sab — SharedArrayBuffer
   */
  constructor(sab, options = {}) {
    /** @private */
    this._flags = new Uint32Array(sab);
    this._shared =
      options.shared ?? (typeof Atomics !== "undefined" && isSharedBuffer(sab));
    this._suppressNotify = false;
    this._port = null;
    this._onPortMessage = this._handlePortMessage.bind(this);
    this._sendInit = options.sendInit ?? true;
    if (options.port) {
      this.attachPort(options.port);
    }
    if (!this._shared && options.reducePost) {
      this._quietSet = new Set([
        IDX.AVAILABLE_AUDIO,
        IDX.AVAILABLE_VIDEO,
        IDX.VIDEO_DECODER_QUEUE,
        IDX.VIDEO_DECODER_LATENCY,
        IDX.AUDIO_DECODER_QUEUE,
        IDX.MIN_BUFFER_SHORT,
        IDX.MIN_BUFFER_LONG,
        IDX.MIN_BUFFER_EMA,
        IDX.CURRENT_SPEED,
      ]);
    } else {
      this._quietSet = new Set();
    }
  }
  get value() {
    return this._load32(IDX.STATE);
  }

  set value(newState) {
    this._store32(IDX.STATE, newState);
  }

  isStopped() {
    return this.value === STATE.STOPPED;
  }

  isPlaying() {
    return this.value === STATE.PLAYING;
  }

  isPaused() {
    return this.value === STATE.PAUSED;
  }

  start() {
    this.value = STATE.PLAYING;
  }

  pause() {
    this.value = STATE.PAUSED;
  }

  stop() {
    this.value = STATE.STOPPED;
  }

  getSilenceUs() {
    return this._load32(IDX.SILENCE_USEC);
  }

  incSilenceUs(durationUs) {
    this._add32(IDX.SILENCE_USEC, durationUs);
  }

  getCurrentTsSmp() {
    return this._atomicLoad64(IDX.CURRENT_TS);
  }

  setCurrentTsSmp(smpCnt) {
    this._atomicStore64(IDX.CURRENT_TS, smpCnt);
  }

  incCurrentTsSmp(smpCnt) {
    return this._atomicAdd64(IDX.CURRENT_TS, smpCnt);
  }

  resetCurrentTsSmp() {
    this._atomicStore64(IDX.CURRENT_TS, 0);
  }

  getVideoLatestTsUs() {
    return this._atomicLoad64(IDX.VIDEO_LATEST_TS);
  }

  setVideoLatestTsUs(tsUs) {
    this._atomicStore64(IDX.VIDEO_LATEST_TS, tsUs);
  }

  getAudioLatestTsUs() {
    return this._atomicLoad64(IDX.AUDIO_LATEST_TS);
  }

  setAudioLatestTsUs(tsUs) {
    this._atomicStore64(IDX.AUDIO_LATEST_TS, tsUs);
  }

  getPlaybackStartTsUs() {
    return this._atomicLoad64(IDX.PLAYBACK_START_TS);
  }

  setPlaybackStartTsUs(tsUs) {
    this._atomicStore64(IDX.PLAYBACK_START_TS, tsUs);
  }

  getAvailableAudioMs() {
    return this._load32(IDX.AVAILABLE_AUDIO);
  }

  setAvailableAudioMs(durationMs) {
    this._store32(IDX.AVAILABLE_AUDIO, durationMs);
  }

  getAvailableVideoMs() {
    return this._load32(IDX.AVAILABLE_VIDEO);
  }

  setAvailableVideoMs(durationMs) {
    this._store32(IDX.AVAILABLE_VIDEO, durationMs);
  }

  getVideoDecoderQueue() {
    return this._load32(IDX.VIDEO_DECODER_QUEUE);
  }

  setVideoDecoderQueue(numFrames) {
    this._store32(IDX.VIDEO_DECODER_QUEUE, numFrames);
  }

  getVideoDecoderLatency() {
    return this._load32(IDX.VIDEO_DECODER_LATENCY);
  }

  setVideoDecoderLatency(latency) {
    this._store32(IDX.VIDEO_DECODER_LATENCY, latency);
  }

  getAudioDecoderQueue() {
    return this._load32(IDX.AUDIO_DECODER_QUEUE);
  }

  setAudioDecoderQueue(f) {
    this._store32(IDX.AUDIO_DECODER_QUEUE, f);
  }

  getMinBufferMs(type) {
    return this._load32(this._bufTypeIdx(type));
  }

  setMinBufferMs(type, val) {
    return this._store32(this._bufTypeIdx(type), val);
  }

  getCurrentSpeed() {
    return this._load32(IDX.CURRENT_SPEED);
  }

  setCurrentSpeed(val) {
    return this._store32(IDX.CURRENT_SPEED, val * 10_000);
  }

  getClockDriver() {
    return this._load32(IDX.CLOCK_DRIVER);
  }

  setClockDriver(id) {
    this._store32(IDX.CLOCK_DRIVER, id);
  }

  isWaitingForData() {
    return this._load32(IDX.DATA_READY) === 0;
  }

  setWaitingForData(waiting) {
    this._store32(IDX.DATA_READY, waiting ? 0 : 1);
  }

  _bufTypeIdx(type) {
    return type === "short"
      ? IDX.MIN_BUFFER_SHORT
      : type === "long"
        ? IDX.MIN_BUFFER_LONG
        : IDX.MIN_BUFFER_EMA;
  }

  _atomicLoad64(idxs) {
    const idx = idxs[0];
    if (!this._shared) {
      const low = this._load32(idx);
      const high = this._load32(idx + 1);
      return low + high * U32POWER;
    }
    while (true) {
      const high1 = this._load32(idx + 1);
      const low = this._load32(idx);
      const high2 = this._load32(idx + 1);

      if (high1 === high2) {
        return low + high1 * U32POWER;
      }
      // Retry if another thread wrote a new value in the middle
    }
  }

  _atomicStore64(idxs, val) {
    const newLow = val >>> 0;
    const newHigh = (val / U32POWER) >>> 0;

    const idx = idxs[0];
    if (!this._shared) {
      this._store32(idx, newLow, true);
      this._store32(idx + 1, newHigh, true);
      this._notify("store64", idx, val);
      return;
    }
    while (true) {
      const low = this._load32(idx);
      const high = this._load32(idx + 1);

      // Only update if the val hasn't changed
      if (
        Atomics.compareExchange(this._flags, idx + 1, high, newHigh) === high &&
        Atomics.compareExchange(this._flags, idx, low, newLow) === low
      ) {
        break;
      }
      // Retry if another thread wrote a new value in the middle
    }
  }

  _atomicAdd64(idxs, val) {
    if (val >= U32POWER) {
      throw new Error("Added value must be less than 2^32");
    }

    const idx = idxs[0];
    if (!this._shared) {
      const low = this._load32(idx);
      const high = this._load32(idx + 1);
      let newLow = low + val;
      let newHigh = high;

      if (newLow >= U32POWER) {
        newLow = newLow >>> 0;
        newHigh++;
      } else if (newLow < 0) {
        // Resulting negative number isn't expected, store 0 as a failback
        newHigh = high > 0 ? high - 1 : 0;
        newLow = high > 0 ? newLow + U32POWER : 0;
      }

      if (newHigh >= U32POWER) {
        throw new Error("Resulting value exceeds 64 bits");
      }

      this._store32(idx, newLow, true);
      this._store32(idx + 1, newHigh, true);
      this._notify("add64", idx, val);
      return low + high * U32POWER;
    }

    while (true) {
      const low = this._load32(idx);
      const high = this._load32(idx + 1);

      let newLow = low + val;
      let newHigh = high;

      if (newLow >= U32POWER) {
        newLow = newLow >>> 0;
        newHigh++;
      } else if (newLow < 0) {
        // Resulting negative number isn't expected, store 0 as a failback
        newHigh = high > 0 ? high - 1 : 0;
        newLow = high > 0 ? newLow + U32POWER : 0;
      }

      if (newHigh >= U32POWER) {
        throw new Error("Resulting value exceeds 64 bits");
      }

      if (
        Atomics.compareExchange(this._flags, idx + 1, high, newHigh) === high &&
        Atomics.compareExchange(this._flags, idx, low, newLow) === low
      ) {
        return low + high * U32POWER;
      }
      // Retry if another thread wrote a new value in the middle
    }
  }

  attachPort(port) {
    if (!port) return;
    if (this._port) {
      this._detachPort();
    }
    this._port = port;
    this._port.addEventListener("message", this._onPortMessage);
    if (this._sendInit) {
      this._notify("init", 0, Array.from(this._flags));
    }
  }

  isShared() {
    return this._shared;
  }

  _load32(idx) {
    return this._shared ? Atomics.load(this._flags, idx) : this._flags[idx];
  }

  _store32(idx, val, silent) {
    if (this._shared) {
      Atomics.store(this._flags, idx, val);
    } else {
      this._flags[idx] = val >>> 0;
    }
    if (!silent && !this._shared) this._notify("store32", idx, val);
  }

  _add32(idx, val) {
    if (this._shared) {
      Atomics.add(this._flags, idx, val);
    } else {
      this._flags[idx] = (this._flags[idx] + val) >>> 0;
      this._notify("add32", idx, val);
    }
  }

  _notify(op, idx, value) {
    if (this._shared || !this._port || this._suppressNotify) return;
    if (this._quietSet?.has(idx)) return;
    this._port.postMessage({
      type: "state:update",
      op,
      idx,
      value,
    });
  }

  _handlePortMessage(ev) {
    const msg = ev.data;
    if (!msg || msg.type !== "state:update") return;

    this._suppressNotify = true;
    if (msg.op === "init" && Array.isArray(msg.value)) {
      this._flags.set(msg.value);
    } else if (msg.op === "store32") {
      this._store32(msg.idx, msg.value, true);
    } else if (msg.op === "add32") {
      this._add32(msg.idx, msg.value);
    } else if (msg.op === "store64") {
      this._atomicStore64([msg.idx, msg.idx + 1], msg.value);
    } else if (msg.op === "add64") {
      this._atomicAdd64([msg.idx, msg.idx + 1], msg.value);
    }
    this._suppressNotify = false;
  }

  _detachPort() {
    if (!this._port) return;
    this._port.removeEventListener("message", this._onPortMessage);
    this._port = null;
  }
}
