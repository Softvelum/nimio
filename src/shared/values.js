export const STATE = {
  STOPPED: 0,
  PLAYING: 1,
  PAUSED: 2,
};
export const IDX = {
  STATE: 0,
  SILENCE_USEC: 1,
  CURRENT_TS: [2, 3],
  AVAILABLE_AUDIO: 4,
  AVAILABLE_VIDEO: 5,
  VIDEO_DECODER_QUEUE: 6,
  VIDEO_DECODER_LATENCY: 7,
  AUDIO_DECODER_QUEUE: 8,
  PLAYBACK_START_TS: [9, 10],
  VIDEO_LATEST_TS: [11, 12],
  AUDIO_LATEST_TS: [13, 14],
  MIN_BUFFER_SHORT: 15,
  MIN_BUFFER_LONG: 16,
  MIN_BUFFER_EMA: 17,
  CURRENT_SPEED: 18,
  // Who moves the playback clock: 0 is the main thread, any other value is
  // the id of the audio worklet node that does. Written by the main thread.
  CLOCK_DRIVER: 19,
  // The clock driver's decision: 0 while playback waits for data, 1 once it
  // has enough. A zeroed state so reads as "main thread drives, waiting".
  DATA_READY: 20,
};
export const MODE = {
  LIVE: "live",
  VOD: "vod",
  PEND: "pend",
};
export const ERROR = {
  NO_SRC: "No playable sources found",
  NOT_SUP: "Player is not supported in current browser",
  MODE_SWITCH: "Failed to switch playback mode",
};
export const AUDIO_BLOCK_FRAMES = 128;
