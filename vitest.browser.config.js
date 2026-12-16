import { mergeConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import viteConfig from "./vite.config";

// Real-browser tests for behavior jsdom cannot exercise: CSS layout
// (height definiteness probing), ResizeObserver feedback loops, and the
// playback clock on a real AudioContext and AudioWorklet.
//
// Environment:
//   NIMIO_BROWSERS        comma list of chromium, firefox, webkit
//                         (default: chromium)
//   NIMIO_ISOLATED=1      serve with cross-origin isolation, so the player
//                         uses SharedArrayBuffer; without it the player
//                         mirrors its state through a MessagePort
//   NIMIO_CHROME_CHANNEL  e.g. "chrome": run the installed browser instead
//                         of Playwright's Chromium build

const isolated = process.env.NIMIO_ISOLATED === "1";

// Browsers must block audio until a user gesture, as they do for a page a
// user opens: the tests rely on an AudioContext that starts suspended.
// Chromium blocks Web Audio only under the document-user-activation policy
// ("user-gesture-required" covers media elements and leaves it running).
const launchOptions = {
  chromium: () => ({
    args: ["--autoplay-policy=document-user-activation-required"],
    ...(process.env.NIMIO_CHROME_CHANNEL
      ? { channel: process.env.NIMIO_CHROME_CHANNEL }
      : {}),
  }),
  firefox: () => ({
    firefoxUserPrefs: {
      "media.autoplay.default": 5, // block audible and inaudible
      "media.autoplay.block-webaudio": true,
    },
  }),
  webkit: () => ({}),
};

function playwrightInstances() {
  const names = (process.env.NIMIO_BROWSERS || "chromium")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  return names.map((browser) => {
    if (!launchOptions[browser]) {
      throw new Error(`NIMIO_BROWSERS: unknown browser "${browser}"`);
    }
    return {
      browser,
      provider: playwright({ launchOptions: launchOptions[browser]() }),
    };
  });
}

// Vitest's browser server sends `server.headers` with every response,
// including the page that hosts the tests.
const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

// Shared by the Playwright run (this file) and the WebDriver run
// (vitest.webdriver.config.js).
export function browserTestConfig(browser) {
  return mergeConfig(viteConfig, {
    server: isolated ? { headers: isolationHeaders } : {},
    define: { __NIMIO_ISOLATED__: JSON.stringify(isolated) },
    test: {
      include: ["tests/browser/**/*.test.js"],
      silent: "passed-only",
      globals: true,
      setupFiles: ["tests/browser/setup.js"],
      browser: {
        enabled: true,
        screenshotFailures: false,
        ...browser,
      },
    },
  });
}

export default browserTestConfig({
  headless: true,
  instances: playwrightInstances(),
});
