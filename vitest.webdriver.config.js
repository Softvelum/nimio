import { webdriverio } from "@vitest/browser-webdriverio";
import { browserTestConfig } from "./vitest.browser.config";

// The same browser tests in the browsers installed on this machine, driven
// through WebDriver: Safari (safaridriver) and Firefox (geckodriver).
// Playwright's WebKit is the engine only and Safari's own audio policies
// differ; Playwright's Firefox is a patched build that may not start on a
// new macOS release.
//
// Environment:
//   NIMIO_WEBDRIVER_BROWSERS  comma list of safari, firefox (default: safari)
//   NIMIO_ISOLATED=1          works as in the main config
//
// Safari needs "Allow Remote Automation" enabled in its Develop menu and has
// no headless mode, so a run that includes it opens browser windows.

const capabilities = {
  safari: {},
  firefox: {
    "moz:firefoxOptions": {
      args: ["-headless"],
      // block audio until a user gesture, as the main config does
      prefs: {
        "media.autoplay.default": 5,
        "media.autoplay.block-webaudio": true,
      },
    },
  },
};

const names = (process.env.NIMIO_WEBDRIVER_BROWSERS || "safari")
  .split(",")
  .map((n) => n.trim())
  .filter(Boolean);

export default browserTestConfig({
  headless: !names.includes("safari"),
  instances: names.map((browser) => {
    if (!capabilities[browser]) {
      throw new Error(`NIMIO_WEBDRIVER_BROWSERS: unknown browser "${browser}"`);
    }
    return {
      browser,
      provider: webdriverio({
        capabilities: {
          // Vitest's provider switches frames with a command WebdriverIO 10
          // no longer has in WebDriver BiDi sessions
          "wdio:enforceWebDriverClassic": true,
          ...capabilities[browser],
        },
      }),
    };
  }),
});
