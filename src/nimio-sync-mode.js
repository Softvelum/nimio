export const NimioSyncMode = {
  _createSyncModeParams() {
    this._syncModeParams = {};
    this._onSyncModeParams = (data) => {
      this._syncModeParams.playerTimeMs = data.playerTimeMs;
      this._syncModeParams.serverTimeMs = data.serverTimeMs;
    };
    this._eventBus.on("nimio:sync-mode-params", this._onSyncModeParams);
  },

  _initSyncModeParams(frame) {
    if (frame.chunkType === "key" || this._noVideo) {
      let srvTimeDiffUs = frame.showTime - this._syncModeParams.serverTimeMs;
      this._syncModeParams.ptsOffsetMs =
        this._syncModeParams.playerTimeMs + (srvTimeDiffUs - frame.pts) / 1000;
      this._syncModeParams.inited = true;
      this._applySyncModeParams();
    }
  },

  _applySyncModeParams() {
    let smParams = this._syncModeParams;
    if (!smParams.inited || smParams.applied) return;

    // The engine's controller drives the clock while no worklet does, so it
    // gets the offset without waiting for a node.
    this._latencyCtrl.syncModePtsOffset = smParams.ptsOffsetMs;
    if (!this._audioNode) return;

    this._audioNode.port.postMessage({
      type: "sync-mode-params",
      ptsOffsetMs: smParams.ptsOffsetMs,
    });
    smParams.applied = true;
  },
};
