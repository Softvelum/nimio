import audioProcUrl from "./audio/nimio-processor?worker&url"; // ?worker&url - Vite initiate new Rollup build
import wsTransportUrl from "./transport/web-socket?worker&url";
import { IDX, MODE, STATE } from "./shared/values";
import { runCleanupSteps } from "./shared/helpers";
import { StateManager } from "./state-manager";
import { SLDPManager } from "./sldp/manager";
import { PlaybackContext } from "./playback/context";
import { FrameBuffer } from "./media/buffers/frame-buffer";
import { WritableAudioBuffer } from "./media/buffers/writable-audio-buffer";
import { WritableTransAudioBuffer } from "./media/buffers/writable-trans-audio-buffer";
import { DecoderFlowVideo } from "./media/decoders/flow-video";
import { DecoderFlowAudio } from "./media/decoders/flow-audio";
import { TimestampManager } from "./media/decoders/timestamp-manager";
import { AudioConfig } from "./audio/config";
import { AudioGapsProcessor } from "./media/processors/audio-gaps-processor";
import { LatencyController } from "./latency-controller";
import { NimioTransport } from "./nimio-transport";
import { NimioRenditions } from "./nimio-renditions";
import { NimioAbr } from "./nimio-abr";
import { NimioSyncMode } from "./nimio-sync-mode";
import { MetricsManager } from "./metrics/manager";
import { LoggersFactory } from "./shared/logger";
import { AudioContextProvider } from "./audio/context-provider";
import { EventBus } from "./event-bus";
import { WorkletLogReceiver } from "./shared/worklet-log-receiver";
import { createSharedBuffer, isSharedBuffer } from "./shared/shared-buffer";
import { Reconnector } from "./reconnector";
import { SyncModeClock } from "./sync-mode/clock";
import { AdvertizerEvaluator } from "./advertizer/evaluator";
import { VUMeterService } from "./vumeter/service";
import { AudioController } from "./audio/controller";
import { MediaGrabber } from "./grabber";
import { MIN_LATENCY } from "./player-config";

export class NimioLive {
  constructor(instanceName, ui, config) {
    this._instName = instanceName;
    this._config = config;
    this._ui = ui;

    this._logger = LoggersFactory.create(this._instName, "Nimio Live");
    this._workletLogReceiver = new WorkletLogReceiver(this._config.workletLogs);
    this._eventBus = EventBus.getInstance(this._instName);

    try {
      this._init();
    } catch (err) {
      this._rollbackInit();
      throw err;
    }
  }

  _init() {
    const idxCount = Object.values(IDX).reduce((total, val) => {
      total += Array.isArray(val) ? val.length : 1;
      return total;
    }, 0);
    this._sab = createSharedBuffer(Uint32Array.BYTES_PER_ELEMENT * idxCount);
    this._sabShared = isSharedBuffer(this._sab);
    this._state = new StateManager(this._sab, {
      shared: this._sabShared,
      reducePost: !this._config.metricsOverlay,
    });
    this._state.stop();

    this._bufferSec = Math.ceil((this._config.fullBufferMs + 200) / 1000);
    this._videoBuffer = new FrameBuffer(this._instName, "Video", 1000);
    this._tempBuffer = new FrameBuffer(this._instName, "Temp", 1000);
    this._noVideo = this._config.audioOnly;
    this._noAudio = this._config.videoOnly;
    this._pauseTimeoutId = null;

    this._onPlayPauseClick = this._onPlayPauseClick.bind(this);
    this._onRenditionChange = this._onRenditionChange.bind(this);
    this._addUIEventHandlers();

    this._metricsManager = MetricsManager.getInstance(this._instName);
    if (this._config.metricsOverlay) {
      this._debugView = this._ui.appendDebugOverlay(
        this._state,
        this._videoBuffer,
      );
    }
    this._timestampManager = TimestampManager.getInstance(this._instName);
    this._timestampManager.init({
      dropZeroDurationFrames: this._config.dropZeroDurationFrames,
    });

    this._resetPlaybackTimestamps();
    // bumped by every playback end and every render loop start: a call
    // interrupted by a listener that stopped (and maybe restarted) playback
    // sees a different generation afterwards
    this._playGen = 0;

    this._decoderFlows = { video: null, audio: null };
    this._initTransport(this._instName, wsTransportUrl);
    this._context = PlaybackContext.getInstance(this._instName);
    this._sldpManager = new SLDPManager(this._instName);
    this._sldpManager.init(this._transport, this._config);
    this._reconnect = new Reconnector(this._instName, this._config.reconnects);

    this._audioWorkletReady = null;
    this._audioInitGen = 0; // bumped by _stopAudio() to cancel a pending init
    // The id under which the shared state names the current audio node as
    // the playback clock's driver (0: no node), and whether that node has
    // reported that it processes audio.
    this._clockNodeSeq = 0;
    this._audioNodeId = 0;
    this._audioNodeAlive = false;
    this._audioConfig = new AudioConfig(48000, 1, 1024); // default values
    this._audioCtxProvider = AudioContextProvider.getInstance(this._instName);
    // Every context state change may hand the clock over, in either direction
    this._unsubClockState = this._audioCtxProvider.onStateChange(() =>
      this._checkClockDriver(),
    );
    this._audioCtrl = AudioController.getInstance(this._instName);
    this._vuMeterSvc = VUMeterService.getInstance(this._instName);

    if (this._config.adaptiveBitrate) {
      this._createAbrController();
    }

    this._advertizerEval = new AdvertizerEvaluator(this._instName);
    this._createLatencyController();
    if (this._config.syncBuffer > 0) {
      this._createSyncModeParams();
    }

    this._playCb = this.play.bind(this);
    this._autoplayTimers = [];
    this._retryCancelled = false; // a pause() cancelled a pending retry
    this._playingBeforeDrop = false; // what the player did when it dropped
    if (this._config.autoplay) this._scheduleAutoplay();

    if (this._config.screenshots) {
      this._createMediaGrabber(this._config.screenshots);
    }
    this._offscreenCanvas = !!this._config.offscreenCanvas;
  }

  // Undo a partially built engine: the same releases destroy() would do for
  // the parts that exist, each isolated, nothing rethrown (the constructor
  // rethrows the original error). The UI handler removal needs no guard: the
  // bus ignores a handler that was never registered.
  _rollbackInit() {
    this._destroyed = true;
    runCleanupSteps(this._logger, "init rollback", [
      ["clock state subscription", () => this._unsubClockState?.()],
      [
        "autoplay",
        () => {
          this._cancelAutoplay();
          this._cancelControlsTimer();
        },
      ],
      ["UI handlers", () => this._removeUIEventHandlers()],
      ["transport handlers", () => this._transport && this._deinitTransport()],
      [
        "sync-mode handler",
        () =>
          this._onSyncModeParams &&
          this._eventBus.off("nimio:sync-mode-params", this._onSyncModeParams),
      ],
      ["reconnector", () => this._reconnect?.destroy()],
      ["SLDP manager", () => this._sldpManager?.destroy()],
      ["overlay", () => this._debugView?.stop()],
      ["transport", () => this._transport?.destroy()],
    ]);
  }

  play() {
    if (this._destroyed || this._state.isPlaying()) return;

    const initialPlay = !this._state.isPaused();
    this._cancelPauseTimeout();
    // during a reconnect wait this play is the reconnect: the pending retry
    // would spend an attempt on a playing engine
    this._reconnect.stop();

    this._beginPlayback();
    const gen0 = this._playGen;
    this._eventBus.emit("nimio:play", { mode: MODE.LIVE });
    // a listener may have destroyed, stopped or restarted the player
    if (this._isInterrupted(gen0)) return;

    this._playbackStarted = false;
    const gen = this._startRenderLoop();

    if (initialPlay) {
      this._sldpManager.start(this._config.streamUrl, this._config.startOffset);
      // start() emits nimio:connection-started: same possibility
      if (this._isInterrupted(gen)) return;
      if (this._debugView) {
        this._debugView.start();
      }
    } else if (this._audioCtxProvider.isSuspended()) {
      this._audioCtxProvider.get().resume();
    }
  }

  pause() {
    if (this._destroyed || this._state.isPaused()) return;
    if (this._state.isStopped()) {
      // a stopped engine has nothing to pause, and marking it paused would
      // make the next play() skip the connection start. During a reconnect
      // wait the user asked for playback to stop: cancel the retry. The
      // event is emitted either way: after an engine-internal stop (server
      // rejection, reconnects exhausted) the UI still shows the pause
      // glyph, and this click must flip it to play, or the button is dead;
      // the next play() is an initial play. The autoplay of a
      // just-constructed player must not play over the pause either. A
      // cancelled retry ends the playback the application still sees: the
      // next closing stop() reports it (this call reports the pause).
      this._cancelAutoplay();
      if (this._reconnect.pending) this._retryCancelled = true;
      this._reconnect.stop();
      this._eventBus.emit("nimio:pause", { mode: MODE.LIVE });
      return;
    }

    this._state.pause();
    this._latencyCtrl.pause();
    this._reconnect.stop();
    if (this._isAutoAbr()) this._abrController.stop();
    this._pauseTimeoutId = setTimeout(() => {
      this._logger.debug("Auto stop");
      this.stop(); // TODO: check possibility to reuse socket
    }, this._config.pauseTimeout);

    this._eventBus.emit("nimio:pause", { mode: MODE.LIVE });
  }

  stop(opts = {}) {
    // timers that would start playback after the stop: the autoplay of a
    // just-constructed player and a reconnect attempt. Cancelled before the
    // early return, since both run while the engine is already stopped.
    const endUnreported = this.hasUnreportedEnd();
    this._retryCancelled = false;
    this._cancelAutoplay();
    this._reconnect.stop();
    const isStopped = this._state.isStopped();
    const closeConnection = !opts.keepConnection;
    // a socket that is still connecting may open after the stop and hold
    // an idle server session: it needs the closing command as well
    const hasSocket = this._transport.connected || this._transport.connecting;
    if (!isStopped || (closeConnection && hasSocket)) {
      this._sldpManager.stop({ closeConnection });
    }
    if (isStopped) {
      // a dropped connection stopped the engine silently because a retry
      // was coming; cancelling that retry (here, or by an earlier pause)
      // ends the playback the application and the UI still see (a detach
      // keeps it for a restart)
      if (endUnreported && closeConnection) {
        this._eventBus.emit("nimio:playback-end", { mode: MODE.LIVE });
      }
      return;
    }

    this._state.stop();
    this._reconnect.reset();
    if (this._debugView) this._debugView.stop();

    if (this._isAutoAbr()) {
      this._abrController.stop({ hard: true });
    }
    this._resetPlayback();
    this._grabber?.stop();

    if (closeConnection) {
      this._eventBus.emit("nimio:playback-end", { mode: MODE.LIVE });
    }
  }

  // True while the application still sees a player whose live playback
  // ended silently: a dropped connection waiting for its retry (a playing
  // player, or a paused one that dropped), or a pause() that cancelled that
  // retry (a paused one). The next closing stop() reports the end; a
  // detach() consumes the state without reporting, so the facade snapshots
  // it before a switch and reports the end itself when the switch is rolled
  // back. A retry pending for a drop during playback makes detach() record
  // a playing state, and the rollback restarts live instead; the paused
  // cases (a pause() during the wait, or a drop while paused) reach the
  // report.
  hasUnreportedEnd() {
    return !!(this._reconnect.pending || this._retryCancelled);
  }

  // The URL is already updated in the config
  setStreamURL() {
    if (this._state.isStopped()) return;

    const playing = this._state.isPlaying();
    this.stop();
    if (playing) this.play();
  }

  attach(ui, params, callback) {
    if (this._ui || this._destroyed) return false;

    if (!params) params = { latency: 0 };
    // no latency or 0 means "keep the current one"
    const givenMs = params.latency * 1000;
    let latencyMs = givenMs > 0 ? this._atLeastMinLatency(givenMs) : givenMs;
    if (
      latencyMs > 0 &&
      !this._config.syncBuffer &&
      this._config.latency !== latencyMs
    ) {
      if (latencyMs !== givenMs) this._warnLatencyRaised();
      params.latency = latencyMs;
      if (this._config.latencyTolerance > 0) {
        let tolerDiff = this._config.latencyTolerance - this._config.latency;
        if (tolerDiff < 50) tolerDiff = 50;
        params.latencyTolerance = latencyMs + tolerDiff;
      }
      this.setParameters(params);
    }

    // idle and error attaches show the stopped look: no capture stream
    this._attachUI(ui, { idle: !!(params.idle || params.pbError) });

    if (params.pbError) {
      // the stream isn't in fact discontinued, but it couldn't be played
      // via both live and vod players, so the error notification should be
      // shown, over the stopped look
      this._ui.showStopped();
      this._eventBus.emit("aux:playback-error", {
        type: "NO_SRC",
        mode: MODE.LIVE,
        stop: true,
      });

      if (callback) callback();
      return true;
    }

    if (params.idle) {
      // take the UI without starting anything: the caller keeps us stopped
      // (the facade's stop() in VOD mode); a later play() is an initial play.
      // No live playback-end is emitted, so give the UI the stopped look here
      // (splash, captions, controls; a capture stream left from an earlier
      // live playback is released too)
      this._ui.showStopped();
      if (callback) callback();
      return true;
    }

    this._beginPlayback();
    this._playbackStarted = false;
    const gen = this._startRenderLoop();

    // A connected transport is the preserved server session (kept alive
    // across the VOD detach); reuse it whatever state was recorded at detach,
    // so returning to live never opens a second session. Reuse needs the
    // session's stream metadata: a detach during the status codec check
    // cancels that commit, and then only a new handshake can play.
    this._transport.connected && this._sldpManager.sessionReady
      ? this._sldpManager.requestCurrentStreams()
      : this._sldpManager.start(
          this._config.streamUrl,
          this._config.startOffset,
        );
    // start() emits nimio:connection-started; a listener may have destroyed
    // the player (the attach did not take) or stopped it (it stays attached
    // and stopped, as with pbError: false would tell the facade the engine
    // never took the UI, leaving it un-attachable)
    if (this._destroyed) return false;
    // a restart from the listener started its own overlay
    if (this._debugView && !this._isInterrupted(gen)) this._debugView.start();
    if (callback) callback();
    return true;
  }

  // True when playback ended or restarted since `gen` was captured.
  _isInterrupted(gen) {
    return this._state.isStopped() || gen !== this._playGen;
  }

  // Each loop carries the generation it was started with; a callback of a
  // superseded loop (restart from a listener, play after pause) exits.
  _startRenderLoop() {
    const gen = ++this._playGen;
    requestAnimationFrame(() => this._renderVideoFrame(gen));
    return gen;
  }

  detach(callback) {
    if (!this._ui) {
      // Nothing to release; the detach is complete.
      if (callback) callback();
      return true;
    }

    // the state the application sees: a connection that dropped during
    // playback and waits for its retry is still a playing player (the
    // engine itself is stopped), so a seek into VOD plays the archive and a
    // rollback restarts live, as a seek during playback does; one that
    // dropped while paused keeps the pause (the archive opens paused)
    this._context.setState(
      this._reconnect.pending && this._playingBeforeDrop
        ? STATE.PLAYING
        : this._state.value,
      false,
    );
    // also cancels a retry _onDisconnect() scheduled (its prologue runs
    // before the early return on a stopped engine), which would otherwise
    // play() on a detached engine
    this.stop({ keepConnection: true });
    if (this._sldpManager.sessionReady) {
      // the session has stream metadata: keep it for a later attach()
      this._sldpManager.keepAliveConnection();
    } else if (this._transport.connected || this._transport.connecting) {
      // nothing to reuse (attach() would handshake anyway): close it now;
      // a socket still connecting would otherwise open while detached and
      // hold an idle server session until the next start
      this._sldpManager.stop({ closeConnection: true });
    }

    if (this._debugView) {
      this._debugView.clear();
    }
    this._detachUI();

    if (callback) callback();

    return true;
  }

  goto(latencySec) {
    // zero, negative, infinite or not a number: no tolerance is computed
    // from it
    if (!(latencySec > 0 && isFinite(latencySec))) return false;
    if (this._destroyed) return false;

    const givenMs = latencySec * 1000;
    let latencyMs = this._atLeastMinLatency(givenMs);
    if (this._config.syncBuffer > 0 || this._config.latency === latencyMs) {
      return false;
    }
    if (latencyMs !== givenMs) this._warnLatencyRaised();

    let params = { latency: latencyMs };
    if (this._config.latencyTolerance > 0) {
      let tolerDiff = this._config.latencyTolerance - this._config.latency;
      if (tolerDiff < 50) tolerDiff = 50;
      params.latencyTolerance = latencyMs + tolerDiff;
    }
    this.setParameters(params);

    return true;
  }

  destroy() {
    if (this._destroyed) return; // the facade and a rollback may both call it
    this._destroyed = true;
    // every stage runs even if an earlier one throws (an application
    // listener invoked from the closing stop, for example); the first error
    // is rethrown once the engine has released everything
    const errors = runCleanupSteps(this._logger, "destroy", [
      ["clock state subscription", () => this._unsubClockState?.()],
      ["stop", () => this.stop()],
      // stop() returns early on a stopped engine, and _resetPlayback() may
      // have thrown before its last steps: release whatever still exists
      ["media resources", () => this._releaseMediaResources()],
      ["UI handlers", () => this._removeUIEventHandlers()],
      ["transport handlers", () => this._deinitTransport()],
      [
        "sync-mode handler",
        () => {
          if (this._onSyncModeParams) {
            this._eventBus.off(
              "nimio:sync-mode-params",
              this._onSyncModeParams,
            );
          }
        },
      ],
      ["reconnector", () => this._reconnect.destroy()],
      // a status reply or setup timer of the stopped run must do nothing
      ["SLDP manager", () => this._sldpManager.destroy()],
      // last: the closing stop posted by stop() is processed by the worker
      // before the terminate request, so the server session ends cleanly
      ["transport", () => this._transport.destroy()],
    ]);
    if (errors.length) throw errors[0];
  }

  setParameters(params) {
    if (this._destroyed) return;

    // The tolerance is checked against the latency, so the latency of the
    // same call is applied first, whatever the order of the keys.
    let names = [];
    for (let p in params) {
      if (p === "latency") names.unshift(p);
      else names.push(p);
    }

    let latencyParams = { count: 0 };
    for (let p of names) {
      switch (p) {
        case "latency":
          if (this._config.syncBuffer > 0) {
            this._logger.error(
              "Latency parameter can't be set if buffer synchronization is enabled",
            );
            break;
          }
          let latency = parseInt(params.latency);
          if (isNaN(latency) || this._isNegative(params.latency)) {
            this._logger.error(
              "Latency parameter isn't a number or is negative. Skipping.",
            );
            break;
          }
          if (latency === 0) {
            // 0 means "keep the current latency", as in goto() and attach().
            // Raised to the minimum it would be a decrease nobody asked for.
            this._logger.warn("Latency parameter is 0. Skipping.");
            break;
          }
          if (latency < MIN_LATENCY) {
            this._warnLatencyRaised();
            latency = MIN_LATENCY;
          }
          if (latency !== this._config.latency) {
            latencyParams.prevLatency = this._config.latency;
            latencyParams.latency = latency;
            latencyParams.count++;
            this._config.latency = latency;
          }
          break;
        case "latencyTolerance":
          if (this._config.syncBuffer > 0) {
            this._logger.error(
              "Latency tolerance can't be set if buffer synchronization is enabled",
            );
            break;
          }

          let latencyTolerance = parseInt(params.latencyTolerance);
          if (
            isNaN(latencyTolerance) ||
            this._isNegative(params.latencyTolerance)
          ) {
            this._logger.error(
              "Latency tolerance isn\'t a number or is negative. Skipping.",
            );
            break;
          }

          const away = this._awayFromLatency(latencyTolerance);
          if (away !== latencyTolerance) {
            this._logger.warn(
              `Latency tolerance can't be less or too close to the latency parameter. Automatically adjusting latency tolerance to ${away}`,
            );
            latencyTolerance = away;
          }

          if (latencyTolerance !== this._config.latencyTolerance) {
            this._config.latencyTolerance = latencyTolerance;
            latencyParams.latencyTolerance = latencyTolerance;
            latencyParams.count++;
          }
          break;
        default:
          this._logger.warn(
            `Attempt to set not permitted parameter ${p} = ${params[p]}`,
          );
          break;
      }
    }
    if (
      latencyParams.latency > 0 &&
      latencyParams.latencyTolerance === undefined &&
      this._config.latencyTolerance > 0
    ) {
      // The latency controller keeps the tolerance as a distance from the
      // latency, so it needs the tolerance again with a new latency. The
      // new latency may have reached it: the tolerance then follows, with
      // no warning, because the caller gave none.
      this._config.latencyTolerance = this._awayFromLatency(
        this._config.latencyTolerance,
      );
      latencyParams.latencyTolerance = this._config.latencyTolerance;
    }
    if (latencyParams.count > 0) {
      this._updateLatencyParams(latencyParams);
      if (latencyParams.latency > 0 && this._abrController) {
        // TODO: update abr controller buffering with the new latency value
        if (
          this._config.latency >= latencyParams.prevLatency + 50 &&
          this._context.autoAbr
        ) {
          this._abrController.stop({ hard: true });
          this._abrController.start();
        }
        this._abrController.setBuffering(this._config.latency);
      }
    }
  }

  getCaptionTracks() {
    if (!this._ui || !this._ui.captionController) return {};
    return this._ui.captionController.getCaptionTracks();
  }

  getCurrentCaptionTrack() {
    if (!this._ui || !this._ui.captionController) return {};
    return this._ui.captionController.getCurrentCaptionTrack();
  }

  setCaptionTrack(name) {
    if (!this._ui || !this._ui.captionController) return false;
    return this._ui.captionController.setCaptionTrack(name);
  }

  getCurrentTimestamp() {
    // if (this._audioCtxProvider.isSuspended()) {
    //   return this._latencyCtrl.getCurrentVideoTime();
    // } else {
    //   return this._latencyCtrl.getCurrentTsUs();
    // }
    // TODO: complete implementation of this method
    return 0;
  }

  // Two checks: parseInt() turns -0.5 into -0, which is not below zero,
  // and parseFloat() does the same with "-0x10", which parseInt() reads
  // as -16.
  _isNegative(value) {
    return parseInt(value) < 0 || parseFloat(value) < 0;
  }

  // A tolerance that is set (0 means not set) stays at least 50 ms above the
  // latency.
  _awayFromLatency(latencyTolerance) {
    const min = this._config.latency + 50;
    return latencyTolerance > 0 && latencyTolerance < min
      ? min
      : latencyTolerance;
  }

  _atLeastMinLatency(latencyMs) {
    return latencyMs >= 0 && latencyMs < MIN_LATENCY ? MIN_LATENCY : latencyMs;
  }

  _warnLatencyRaised() {
    this._logger.warn(
      `Latency parameter can't be less than ${MIN_LATENCY} ms. Automatically adjusting latency to ${MIN_LATENCY}`,
    );
  }

  _attachUI(ui, { idle = false } = {}) {
    this._ui = ui;
    // an idle attach shows the stopped look; no capture stream for it
    this._ui.toggleMode(MODE.LIVE, { capture: !idle });
  }

  _detachUI() {
    this._ui.setDetached();
    this._ui = undefined;
  }

  _addUIEventHandlers() {
    this._eventBus.on("ui:play-pause-click", this._onPlayPauseClick);
    this._eventBus.on("ui:rendition-select", this._onRenditionChange);
  }

  _removeUIEventHandlers() {
    this._eventBus.off("ui:play-pause-click", this._onPlayPauseClick);
    this._eventBus.off("ui:rendition-select", this._onRenditionChange);
  }

  _onPlayPauseClick(data) {
    if (data.mode !== MODE.LIVE) return;
    data.play ? this.play() : this.pause();
  }

  _renderVideoFrame(gen) {
    if (
      this._destroyed ||
      gen !== this._playGen ||
      this._noVideo ||
      !this._state.isPlaying()
    ) {
      return true;
    }

    requestAnimationFrame(() => this._renderVideoFrame(gen));
    if (0 === this._playbackStartTsUs) return true;
    // Video waits until the audio worklet set-up has begun. In no-audio
    // state without one it will not begin, so the main thread drives.
    if (null === this._audioWorkletReady && !this._noAudio) return true;

    // The main thread moves the playback clock until the audio worklet
    // can; from then on this loop only reads the position.
    this._checkClockDriver();
    let curPlayedTsUs;
    if (this._state.getClockDriver() === 0) {
      curPlayedTsUs = this._latencyCtrl.incCurrentVideoTime(this._speed);
    } else {
      curPlayedTsUs = this._latencyCtrl.checkStateAndLoadCurrentTsUs();
    }
    this._updateBufferLevelMetrics();

    if (this._latencyCtrl.isPending()) return true;

    const frame = this._videoBuffer.popFrameForTime(curPlayedTsUs);
    if (!frame) {
      // this._logger.debug(`No frame for ${curPlayedTsUs}, 1 frame=${this._videoBuffer.firstFrameTs}, last frame=${this._videoBuffer.lastFrameTs}, buffer length=${this._videoBuffer.length}`);
      return true;
    }

    if (!this._playbackStarted && !this._startPlaybackOutput(frame, gen)) {
      return false;
    }
    let isNeedScreenshot = false;
    if (this._grabber && this._offscreenCanvas) {
      //If we need screenshots with offscreen canvas - let offscreen renderer to take a picture
      isNeedScreenshot = this._grabber.isNeedFrame();
    }
    this._ui.drawFrame(frame, isNeedScreenshot);
    if (this._grabber && !this._offscreenCanvas) {
      this._grabber.handleLiveFrame(frame);
    }
    frame.close();
  }

  // First rendered frame: notify the application, then start the grabber.
  // Returns false (and closes the frame) when a listener destroyed, stopped
  // or restarted the player meanwhile: the buffer the frame came from is
  // already cleared, and this loop is superseded.
  _startPlaybackOutput(frame, gen) {
    this._playbackStarted = true;
    try {
      this._eventBus.emit("nimio:playback-start", { mode: MODE.LIVE });
    } catch (err) {
      // an application listener failed; the popped frame must still be
      // handled below
      this._logger.error("nimio:playback-start listener failed", err);
    }
    if (this._destroyed || this._isInterrupted(gen)) {
      frame.close();
      return false;
    }
    this._grabber?.start(MODE.LIVE);
    return true;
  }

  // TODO: move this function with renderVideoFrame to a separate component
  _setSpeed(speed, availableMs) {
    if (this._speed === speed) return;
    this._speed = speed;
    this._logger.debug(`speed ${speed}`, availableMs);
  }

  _createMainDecoderFlow(type, data) {
    let flowClass = type === "video" ? DecoderFlowVideo : DecoderFlowAudio;
    this._decoderFlows[type] = new flowClass(
      this._instName,
      data.trackId,
      data.timescale,
    );

    let decoderFlow = this._decoderFlows[type];
    decoderFlow.onStartTsNotSet =
      type === "video"
        ? this._onVideoStartTsNotSet.bind(this)
        : this._onAudioStartTsNotSet.bind(this);
    decoderFlow.onDecodingError = this._onDecodingError.bind(this);
    decoderFlow.onSwitchResult = (done, msg) => {
      if (msg && !done) {
        this._logger.error(msg);
      }
      this._onRenditionSwitchResult(type, done);
    };
    decoderFlow.onInputCancel = () => {
      this._sldpManager.cancelStream(decoderFlow.trackId);
    };
    decoderFlow.onDecodedBufferFull = () => this._onDecodedBufferFull(type);

    decoderFlow.setConfig(data.config);
    this._eventBus.emit("transp:track-action", {
      op: "main",
      id: data.trackId,
      type,
    });
  }

  _createNextRenditionFlow(type, data) {
    let flowClass = type === "video" ? DecoderFlowVideo : DecoderFlowAudio;
    this._nextRenditionData.decoderFlow = new flowClass(
      this._instName,
      data.trackId,
      data.timescale,
    );
    this._nextRenditionData.decoderFlow.onInputCancel = () => {
      this._sldpManager.cancelStream(data.trackId);
    };
    this._nextRenditionData.decoderFlow.onDecodedBufferFull = () =>
      this._onDecodedBufferFull(type);
    this._nextRenditionData.decoderFlow.setConfig(data.config);
  }

  _isNextRenditionTrack(trackId) {
    return (
      this._nextRenditionData && this._nextRenditionData.trackId === trackId
    );
  }

  async _onVideoStartTsNotSet(frame) {
    if (this._playbackStartTsUs !== 0) return true;
    if (this._firstVideoFrameTsUs === 0) {
      this._firstVideoFrameTsUs = frame.timestamp;
      if (this._firstAudioFrameTsUs > 0) {
        this._setPlaybackStartTs();
        return true;
      }
    }

    if (
      this._noAudio ||
      (!this._audioContext && this._videoBuffer.getTimeCapacity() >= 0.5)
    ) {
      this._setPlaybackStartTs("video");

      if (
        !this._noAudio &&
        !this._audioBuffer &&
        this._audioCtxProvider.isRunning()
      ) {
        // it doesn't make sense to start no audio mode via audio worklet
        // if audio context is suspended
        await this._startNoAudioMode();
      }
    }

    return true;
  }

  async _onAudioStartTsNotSet(frame) {
    if (
      this._audioConfig.sampleRate !== frame.sampleRate ||
      this._audioConfig.numberOfChannels !== frame.numberOfChannels
    ) {
      this._logger.error(
        `Audio config (sampleRate=${this._audioConfig.sampleRate}, channels=${this._audioConfig.numberOfChannels}) differs from the actual (sampleRate=${frame.sampleRate}, channels=${frame.numberOfChannels}). Abort audio processor initialization.`,
      );
      return false;
    }

    // The following workaround is possible for the case when the ASC header contains channels count equal to 0,
    // which means that the channel layout should be taken from the PCE of the RAW AAC data.
    // if (this._audioConfig.numberOfChannels === 0) {
    //   this._audioConfig.numberOfChannels = frame.numberOfChannels;
    //   if (this._audioBuffer) this._audioBuffer.reset();
    //   if (!this._prepareAudioOutput()) {
    //     return false;
    //   }
    //   this._decoderFlows["audio"].setBuffer(this._audioBuffer, this._state);
    // }

    // create AudioContext with correct sampleRate on first frame
    const gen = this._audioInitGen;
    await this._initAudioProcessor(frame.sampleRate, frame.numberOfChannels);
    if (gen !== this._audioInitGen) {
      // audio was torn down (stop, or an audio output re-preparation) and
      // maybe set up again meanwhile: this frame belongs to the old run and
      // must not touch the new one's state
      return false;
    }

    if (!this._audioContext || !this._audioNode) {
      if (!this._state.isStopped()) {
        this._logger.error(
          "Audio context is not initialized. Can't play audio.",
        );
      }
      this._audioContext = this._audioNode = null;
      return false;
    }

    if (this._firstAudioFrameTsUs === 0) {
      this._firstAudioFrameTsUs = frame.decTimestamp;
      if (this._firstVideoFrameTsUs) {
        this._setPlaybackStartTs();
      } else if (this._noVideo) {
        this._setPlaybackStartTs("audio");
      }
    }

    return true;
  }

  _setPlaybackStartTs(mode) {
    this._playbackStartTsUs =
      mode === undefined
        ? Math.max(this._firstAudioFrameTsUs, this._firstVideoFrameTsUs)
        : mode === "video"
          ? this._firstVideoFrameTsUs
          : this._firstAudioFrameTsUs;
    this._logger.warn(
      `set playback start ts us: ${this._playbackStartTsUs}, mode: ${mode}, video: ${this._firstVideoFrameTsUs}, audio: ${this._firstAudioFrameTsUs}`,
    );
    this._state.setPlaybackStartTsUs(this._playbackStartTsUs);
  }

  _cancelPauseTimeout() {
    if (this._pauseTimeoutId === null) return;
    clearTimeout(this._pauseTimeoutId);
    this._pauseTimeoutId = null;
  }

  _scheduleAutoplay() {
    this._autoplayTimers = [setTimeout(this._playCb, 0)];
    // the controls fade belongs to the autoplay start, not to the play
    // request: a stop() cancels the play only, destroy() cancels both
    this._controlsTimer = setTimeout(() => {
      this._controlsTimer = undefined;
      // a player stopped meanwhile (an early stop, an immediate server
      // rejection) keeps its controls visible
      if (this._ui && !this._state.isStopped()) this._ui.hideControls(true);
    }, 1000);
  }

  // The start shared by play() and attach(): a new playback is what the
  // application sees from now on, so an end a pause() left unreported
  // belongs to the previous one.
  _beginPlayback() {
    this._state.start();
    this._retryCancelled = false;
    this._playingBeforeDrop = false;
    this._latencyCtrl.start();
    if (this._isAutoAbr()) {
      this._startAbrController();
    }
  }

  // a destroyed (or rolled back) engine must not autoplay afterwards
  _cancelAutoplay() {
    for (const id of this._autoplayTimers || []) clearTimeout(id);
    this._autoplayTimers = [];
  }

  _cancelControlsTimer() {
    clearTimeout(this._controlsTimer);
    this._controlsTimer = undefined;
  }

  // Final release of everything _resetPlayback() would release, each part
  // idempotent, for a destroy() whose stop stage did not get that far.
  _releaseMediaResources() {
    this._cancelPauseTimeout();
    this._cancelAutoplay();
    this._cancelControlsTimer();
    this._state.stop(); // ends the render loop even if stop() threw early
    this._abrController?.stop({ hard: true });
    if (this._nextRenditionData) {
      this._nextRenditionData.decoderFlow?.destroy();
      this._nextRenditionData = null;
    }
    for (const type of ["video", "audio"]) {
      if (this._decoderFlows[type]) {
        this._decoderFlows[type].destroy();
        this._decoderFlows[type] = null;
      }
    }
    this._stopAudio();
    this._grabber?.stop();
    this._debugView?.stop();
  }

  _resetPlayback() {
    this._playGen++; // ends the current render loop and interrupted calls
    this._ui.clear();
    this._videoBuffer.reset();
    this._noVideo = this._config.audioOnly;
    this._playbackStarted = false;

    this._stopAudio();
    this._vuMeterSvc.stop();
    this._noAudio = this._config.videoOnly;
    if (this._audioBuffer) {
      this._audioBuffer.reset();
      this._audioBuffer = null;
    }
    this._latencyCtrl.reset();
    if (this._syncModeParams) this._syncModeParams = {};
    this._advertizerEval.reset();

    if (this._nextRenditionData) {
      if (this._nextRenditionData.decoderFlow) {
        this._nextRenditionData.decoderFlow.destroy();
      }
      this._nextRenditionData = null;
    }

    ["video", "audio"].forEach((type) => {
      if (this._decoderFlows[type]) {
        this._decoderFlows[type].destroy();
        this._decoderFlows[type] = null;
      }
    });
    if (this._nalProcessor) this._nalProcessor.reset();

    this._grabber?.stop();

    this._state.setPlaybackStartTsUs(0);
    this._state.setVideoLatestTsUs(0);
    this._state.setAudioLatestTsUs(0);
    this._state.resetCurrentTsSmp();
    this._resetClockState();
    this._resetPlaybackTimestamps();

    this._cancelPauseTimeout();
    this._workletLogReceiver.reset();
  }

  _resetPlaybackTimestamps() {
    this._playbackStartTsUs = 0;
    this._firstAudioFrameTsUs = this._firstVideoFrameTsUs = 0;
  }

  _onDecodingError(kind) {
    if (kind === "video") this._setNoVideo();
    if (kind === "audio") {
      if (!this._noVideo && this._playbackStartTsUs > 0) {
        // audio decoding failed after video started
        // start no audio mode to continue playback with video only
        this._startNoAudioMode();
      } else {
        this._setNoAudio();
      }
    }

    if (this._noVideo && this._noAudio) {
      this._eventBus.emit("aux:playback-error", {
        type: "NO_SRC",
        mode: MODE.LIVE,
        stop: true,
      });
      this.stop();
    }
  }

  _prepareAudioOutput() {
    this._logger.debug("prepareAudioOutput");
    if (this._audioConfig.numberOfChannels < 1) {
      if (!this._noAudio) {
        this._startNoAudioMode();
      }
      return false;
    }

    if (this._noAudio) {
      // Stop no audio mode if it was started previously
      this._stopAudio();
    }

    if (!this._audioBuffer) {
      let AudioBufferClass = this._sabShared
        ? WritableAudioBuffer
        : WritableTransAudioBuffer;
      this._audioBuffer = AudioBufferClass.allocate(
        this._bufferSec * 6, // reserve 6 times buffer size for development (TODO: reduce later)
        this._audioConfig.sampleRate,
        this._audioConfig.numberOfChannels,
        this._audioConfig.sampleCount,
      );

      this._audioBuffer.addPreprocessor(
        new AudioGapsProcessor(
          this._audioConfig.sampleCount,
          this._audioConfig.sampleRate,
          this._logger,
        ),
      );
    }

    return true;
  }

  async _initAudioProcessor(sampleRate, channels, idle) {
    // No-audio mode on top of an existing node: that node already drives the
    // playback clock and _setNoAudio() silenced it. Re-initialising would
    // close its context and freeze video.
    if (idle && this._audioNode) return;
    const gen = this._audioInitGen;
    this._logger.debug(
      `Initialize audio processor, sampleRate=${sampleRate}, channels=${channels}, idle=${idle}, audio context exists=${!!this._audioContext}`,
    );

    if (!this._audioContext || this._audioContext.sampleRate !== sampleRate) {
      this._audioContext = this._audioCtrl.initContext(sampleRate, channels);
      let err;
      if (!this._audioContext) {
        err = "Audio context is not initialized. Can't play audio.";
      } else if (sampleRate !== this._audioContext.sampleRate) {
        err = `Unsupported sample rate ${sampleRate}, audio context has ${this._audioContext.sampleRate}`;
      } else if (!this._audioContext.audioWorklet) {
        err = "AudioWorklet is not supported in this environment";
      }
      if (err) {
        this._logger.error(err);
        this._setNoAudio();
        return;
      }

      // load processor
      this._audioWorkletReady = this._audioContext.audioWorklet
        .addModule(audioProcUrl)
        .catch((err) => {
          if (gen === this._audioInitGen) {
            this._logger.error("Audio worklet error", err);
          }
        });

      this._audioCtrl.initVolume(this._config.volumeId, this._config.muted);
      this._vuMeterSvc.setAudioInfo({ sampleRate, channels });
    }

    await this._audioWorkletReady;
    if (gen !== this._audioInitGen) {
      // audio was stopped (or the engine destroyed) while the module loaded
      this._logger.debug("Audio processor initialization cancelled");
      return;
    }
    if (this._audioNode) return;

    let procOptions = {
      instanceName: this._instName,
      sampleRate: sampleRate,
      stateSab: this._sab,
      stateSabShared: this._sabShared,
      latency: this._config.latency,
      latencyTolerance: this._config.latencyTolerance,
      latencyAdjustMethod: this._config.latencyAdjustMethod,
      reduceMetricsPostMessages: !this._config.metricsOverlay,
      idle: idle || false,
      videoEnabled: !this._noVideo,
      logLevel: this._config.logLevel,
      enableLogs: this._config.workletLogs,
    };

    if (!idle && this._audioBuffer) {
      procOptions.sampleCount = this._audioConfig.sampleCount;
      procOptions.capacity = this._audioBuffer.bufferCapacity;
      if (this._audioBuffer.isShareable) {
        procOptions.audioSab = this._audioBuffer.buffer;
      }
      if (this._config.syncBuffer > 0) {
        procOptions.syncBuffer = this._config.syncBuffer;
      }
    }

    // a new id for every node: a processor left running from an earlier
    // node can never take itself for the driver named in the shared state
    procOptions.clockId = ++this._clockNodeSeq;

    this._audioNode = new AudioWorkletNode(
      this._audioContext,
      "audio-nimio-processor",
      {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [channels],
        processorOptions: procOptions,
      },
    );
    this._audioNodeId = procOptions.clockId;
    this._audioNodeAlive = false;
    this._audioNode.port.addEventListener("message", (event) =>
      this._onAudioNodeMessage(event),
    );

    this._audioNode.port.start();
    this._workletLogReceiver.add(this._audioNode);
    if (!this._state.isShared()) {
      this._state.attachPort(this._audioNode.port);
    }
    if (this._audioBuffer && !this._audioBuffer.isShareable) {
      this._audioBuffer.setPort(this._audioNode.port);
    }

    this._audioCtrl.connectSource(this._audioNode, channels);

    if (this._config.syncBuffer > 0) {
      let smc = new SyncModeClock(this._audioNode.port);
      await smc.sync();
      if (gen !== this._audioInitGen) return; // stopped during the handshake
      this._applySyncModeParams();
    }
    this._sendPendingAdvertizerActions();

    if (this._vuMeterSvc.isInitialized() && !this._vuMeterSvc.isStarted()) {
      this._vuMeterSvc.start();
    }
  }

  _setNoVideo(yes) {
    if (yes === undefined) yes = true;
    this._noVideo = yes;
    this._latencyCtrl.videoEnabled = !yes;
  }

  _setNoAudio(yes) {
    if (yes === undefined) yes = true;
    this._noAudio = yes;
    this._latencyCtrl.audioEnabled = !yes;
    if (this._audioWorkletReady && this._audioNode) {
      this._audioNode.port.postMessage({
        type: "audio-status",
        data: { enabled: !yes },
      });
    }
    this._logger.debug("Set no audio:", yes);
  }

  async _startNoAudioMode() {
    this._setNoAudio();
    try {
      await this._initAudioProcessor(48000, 1, true);
    } catch (err) {
      this._logger.error("Failed to start no audio mode", err);
    }
    this._logger.debug("No audio mode started");
  }

  _stopAudio() {
    this._logger.debug("stopAudio");
    this._audioInitGen++;
    if (this._audioContext) {
      this._audioCtrl.reset();
      this._audioContext = this._audioNode = this._audioWorkletReady = null;
    }
    // A dropped node must not keep the clock: its processor may never run
    // again, and the node that replaces it (real audio after no-audio mode)
    // could not take over. The clock is the main thread's again until that
    // node is alive.
    if (this._state.getClockDriver() !== 0) this._state.setClockDriver(0);
    this._audioNodeId = 0;
    this._audioNodeAlive = false;
    if (this._audioBuffer) {
      this._audioBuffer.reset();
    }
    this._setNoAudio(false);
  }

  _updateBufferLevelMetrics() {
    if (this._isAutoAbr()) {
      let curTimeMs = performance.now();
      if (this._lastBufUpdMs > 0 && curTimeMs - this._lastBufUpdMs >= 100) {
        this._reportBufferLevel(this._latencyCtrl.availableMs("video"));
        this._lastBufUpdMs = curTimeMs;
      }
    }
  }

  _reportBufferLevel(ms) {
    let trackId = this._decoderFlows["video"].trackId;
    this._metricsManager.reportBufLevel(trackId, ms / 1000);
    if (ms < this._lowBufferMs) {
      this._metricsManager.reportLowBuffer(trackId);
    }
  }

  _createLatencyController() {
    this._latencyCtrl = new LatencyController(
      this._instName,
      this._state,
      this._audioConfig,
      this._advertizerEval,
      {
        latency: this._config.latency,
        tolerance: this._config.latencyTolerance,
        adjustMethod: this._config.latencyAdjustMethod,
        video: !this._noVideo,
        audio: !this._noAudio,
        syncBuffer: this._config.syncBuffer,
      },
    );
    this._speed = 1;
    this._latencyCtrl.speedFn = this._setSpeed.bind(this);
  }

  // The audio worklet reports once that it processes audio. A running
  // context alone does not prove it.
  _onAudioNodeMessage(event) {
    const msg = event.data;
    if (!msg || msg.type !== "clock-alive") return;
    if (!this._audioNodeId || msg.id !== this._audioNodeId) return;

    this._audioNodeAlive = true;
    this._checkClockDriver();
  }

  // Hands the playback clock over. The current audio node gets it once it
  // can drive: the node exists, its context runs and it reported alive. The
  // report can arrive before the context's own "running" event, so this runs
  // on both, and on every tick of the render loop. A node that drives while
  // its context is not running cannot advance the position: the main thread
  // takes the clock back, and the node gets it again when the context runs
  // (the alive report is once per node and stays valid). The same holds for
  // a slot that names a node the engine no longer has, or one that was
  // replaced: that node cannot drive, whatever its context does. The main
  // thread is the only writer of the driver slot; this check writes it only
  // on a change.
  _checkClockDriver() {
    const running = this._audioCtxProvider.isRunning();
    const driver = this._state.getClockDriver();
    if (driver !== 0) {
      const current = !!this._audioNode && driver === this._audioNodeId;
      if (running && current) return;
      this._logger.debug(
        current
          ? "Audio context is not running, the main thread takes the clock"
          : `Audio node ${driver} is gone, the main thread takes the clock`,
      );
      this._state.setClockDriver(0);
    }

    if (!this._audioNode || !this._audioNodeAlive) return;
    if (!running) return;

    // A position that stood still through a gap must not be handed over as
    // it is. Shared-state writes reach the worklet in order, so the resync
    // comes before the driver write.
    this._latencyCtrl.releaseClock();
    this._logger.debug(`Audio node ${this._audioNodeId} drives the clock`);
    this._state.setClockDriver(this._audioNodeId);
  }

  // After a reset the main thread drives and playback waits for data.
  _resetClockState() {
    this._state.setClockDriver(0);
    this._state.setWaitingForData(true);
  }

  // Both latency controllers (this one and the worklet's) take the new
  // thresholds, but they share one playback position: only one side may seek
  // on a lowered latency, or the position would move twice. It is the side
  // the shared state names as the clock's driver.
  _updateLatencyParams(params) {
    const driver = this._state.getClockDriver();
    const workletSeeks = driver !== 0 && driver === this._audioNodeId;
    if (this._audioNode) {
      this._audioNode.port.postMessage({
        type: "latency-params",
        data: { ...params, seek: workletSeeks },
      });
    }
    this._latencyCtrl.setParams({ ...params, seek: !workletSeeks });
  }

  _createMediaGrabber(params) {
    this._grabber = MediaGrabber.getInstance(this._instName);
    const rate = params?.rate ?? -1;
    this._grabber.setRate(rate);
    this._grabber.onScreenshotReady((img, ts) => {
      this._eventBus.emit("nimio:screenshot", img, ts);
    });
  }

  _onDecodedBufferFull(type) {
    if (!this._state.isPaused()) {
      return;
    }
    this._logger.warn(`Auto stop on ${type} buffer fill`);
    this._cancelPauseTimeout();
    this.stop();
  }
}

Object.assign(NimioLive.prototype, NimioTransport);
Object.assign(NimioLive.prototype, NimioRenditions);
Object.assign(NimioLive.prototype, NimioAbr);
Object.assign(NimioLive.prototype, NimioSyncMode);
