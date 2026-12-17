import type { Browser, BrowserType } from 'playwright-core';

// Observe the fixture's console message inside renderOpenCutGraphic, not the
// progress notification that precedes rasterization. Keep Chromium offline.
export function probeCapture(
  browserType: BrowserType,
  entered: () => void,
  stopped: () => void,
) {
  const { connect, launchServer } = browserType;
  browserType.launchServer = async (options) => {
    const server = await launchServer.call(browserType, options);
    server.once('close', stopped);
    return server;
  };
  browserType.connect = new Proxy(connect, {
    async apply(target, receiver, args) {
      const browser: Browser = await Reflect.apply(target, receiver, args);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => {
        const context = await newContext(options);
        context.on('console', (message) => {
          if (message.text() === 'stall-entered') entered();
        });
        return context;
      };
      return browser;
    },
  });
  return () => {
    browserType.connect = connect;
    browserType.launchServer = launchServer;
  };
}
