import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { chromium } from 'playwright-core';
import type {
  Browser,
  BrowserContext,
  BrowserServer,
  Page,
} from 'playwright-core';
import type { GraphicFrame } from './browser.js';
import type { ReactGraphicBundle } from './compiler.js';
import { graphicsDiagnostics } from './diagnostics.js';

import { adapterVersions, reactGraphicsBackend } from './compiler.js';
export { compileReactGraphic } from './compiler.js';
export { parseTemplateProps } from './template-props.js';
export type { GraphicTemplate } from './template-props.js';
export type { BuiltinGraphic, ReactGraphicBundle } from './compiler.js';

const browserChannel = 'chromium-headless-shell';
const { registry } = createRequire(import.meta.url)(
  'playwright-core/lib/coreBundle',
) as {
  registry: {
    registry: {
      findExecutable(name: string): { executablePath(): string | undefined };
    };
  };
};

const origin = 'https://graphics.opencut.invalid';
const startTimeout = 15_000;
const frameTimeout = 10_000;
const html =
  '<!doctype html><meta charset=utf-8><link rel=stylesheet href="/graphic.css"><div id=graphic></div><script defer src="/graphic.js"></script>';
const policy =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; font-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export async function graphicsRuntime() {
  const path =
    registry.registry.findExecutable(browserChannel).executablePath() ?? '';
  const installed = await access(path, constants.X_OK).then(
    () => true,
    () => false,
  );
  return {
    installed,
    path,
    backend: reactGraphicsBackend,
    adapters: adapterVersions(),
  };
}

interface Surface {
  key: string;
  context: BrowserContext;
  page: Page;
  fixedTemplateProps: boolean;
  provider: boolean;
  error?: string;
}

export function openReactGraphics(
  cjkFont: () => Promise<Buffer>,
  track: (pid: number | undefined, stop: (error: Error) => void) => () => void,
) {
  const profile = process.env.OPENCUT_GRAPHICS_BENCHMARK === '1';
  let worker:
    Promise<{ server: BrowserServer; browser: Promise<Browser> }> | undefined;
  const surfaces = new Map<string, Surface>();
  let view: Surface | undefined;
  let untrack: (() => void) | undefined;
  function attach(server: BrowserServer) {
    untrack?.();
    untrack = track(server.process().pid, (error) => {
      budgetError = error;
      void close().catch(() => {});
    });
  }
  let closePromise: Promise<void> | undefined;
  let budgetError: Error | undefined;
  let active = false;
  let serial = 0;

  const close = () =>
    (closePromise ??= (async () => {
      const running = await worker?.catch(() => undefined);
      if (!running) return;
      try {
        await Promise.all(
          [...surfaces.values()]
            .filter(
              (surface) => surface !== view || !active || surface.provider,
            )
            .map(disposeSurface),
        );
        surfaces.clear();
      } finally {
        await running.server.kill();
      }
    })());

  async function disposeSurface(surface: Surface) {
    const disposal = surface.page
      .evaluate(async () => window.disposeOpenCutGraphic?.())
      .catch(() => {});
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, 1000);
      void disposal.then(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  async function browser() {
    if (closePromise) throw new Error('The graphics renderer is closed.');
    const running = await (worker ??= chromium
      .launchServer({
        host: '127.0.0.1',
        chromiumSandbox: true,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        channel: browserChannel,
        headless: true,
        timeout: startTimeout,
        args: ['--force-color-profile=srgb', '--disable-background-networking'],
      })
      .then(async (server) => {
        if (closePromise) {
          await server.kill();
          throw new Error('The graphics renderer is closed.');
        }
        attach(server);
        server.once('close', () => untrack?.());
        return {
          server,
          browser: chromium.connect(server.wsEndpoint(), {
            timeout: startTimeout,
          }),
        };
      }));
    return running.browser;
  }

  async function surface(
    bundle: ReactGraphicBundle,
    { timing: { width, height }, raster, props }: GraphicFrame,
    key: string,
    density: number,
  ) {
    if (bundle.backend !== reactGraphicsBackend)
      throw new Error(
        `Graphics bundle requires '${bundle.backend}'. Install the matching OpenCut runtime.`,
      );
    if (view?.key === key) return view;
    const cached = surfaces.get(key);
    if (cached) {
      surfaces.delete(key);
      surfaces.set(key, cached);
      return (view = cached);
    }
    view = undefined;
    if (surfaces.size >= 4) {
      const oldest = surfaces.values().next().value!;
      surfaces.delete(oldest.key);
      await disposeSurface(oldest);
      await oldest.context.close();
    }
    const context = await (
      await browser()
    ).newContext({
      viewport: raster ?? { width, height },
      deviceScaleFactor: density,
      acceptDownloads: false,
      serviceWorkers: 'block',
      offline: true,
      locale: 'en-US',
      timezoneId: 'UTC',
      reducedMotion: 'no-preference',
    });
    const page = await context.newPage();
    const next: Surface = {
      key,
      context,
      page,
      fixedTemplateProps: false,
      provider: bundle.adapter === 'provider',
    };
    const diagnostic = graphicsDiagnostics(bundle.sourceMap);
    view = next;
    surfaces.set(key, next);
    await context.routeWebSocket('**/*', (socket) => socket.close());
    const files: Record<string, [string, string | (() => Promise<Buffer>)]> = {
      [origin + '/cjk.ttf']: ['font/ttf', cjkFont],
      [origin + '/']: ['text/html; charset=utf-8', html],
      [origin + '/graphic.js']: [
        'application/javascript; charset=utf-8',
        bundle.js,
      ],
      [origin + '/graphic.css']: [
        'text/css; charset=utf-8',
        '@font-face{font-family:"OpenCut CJK";src:url("/cjk.ttf") format("truetype");font-weight:100 900;unicode-range:U+2E80-2FFF,U+3000-30FF,U+31C0-31EF,U+3400-9FFF,U+F900-FAFF,U+FF00-FFEF,U+20000-2FFFF}' +
          'html{font-family:"OpenCut CJK",system-ui,sans-serif}html,body,#graphic{margin:0;width:100%;height:100%;overflow:hidden}*,*::before,*::after{animation:none!important;transition:none!important}\n' +
          bundle.css,
      ],
    };
    await context.route('**/*', async (route) => {
      const request = route.request();
      const url = request.url();
      const resource = files[url];
      if (
        !resource ||
        request.method() !== 'GET' ||
        (request.isNavigationRequest() &&
          (url !== origin + '/' || page.url() !== 'about:blank'))
      ) {
        next.error ??=
          'A graphics component requested an unavailable resource or navigation.';
        return route.abort('blockedbyclient');
      }
      await route.fulfill({
        contentType: resource[0],
        body:
          typeof resource[1] === 'string' ? resource[1] : await resource[1](),
        headers: {
          'content-security-policy': policy,
          'x-content-type-options': 'nosniff',
        },
      });
    });
    context.on('page', (popup) => {
      next.error ??= 'A graphics component attempted to open a window.';
      void popup.close().catch(() => {});
    });
    page.on('pageerror', (error) => {
      next.error ??= diagnostic(error);
    });
    await page.goto(origin + '/', { waitUntil: 'load', timeout: startTimeout });
    next.fixedTemplateProps = await page.evaluate(
      async ({ resources, templateProps }) => {
        await window.setOpenCutGraphicResources(resources);
        if (!templateProps || !window.setOpenCutTemplateProps) return false;
        window.setOpenCutTemplateProps(templateProps);
        return true;
      },
      {
        resources: bundle.resources,
        templateProps: bundle.template ? props : undefined,
      },
    );
    return next;
  }

  return {
    close,
    detach() {
      untrack?.();
      untrack = undefined;
      return !closePromise && !budgetError && !active && !view?.error;
    },
    async resume() {
      const running = await worker;
      if (!running || closePromise || !(await running.browser).isConnected())
        return false;
      attach(running.server);
      return true;
    },
    async frame(
      bundle: ReactGraphicBundle,
      request: GraphicFrame,
      signal?: AbortSignal,
      preparedTemplateKey?: string,
      density = 1,
    ) {
      signal?.throwIfAborted();
      if (closePromise) throw new Error('The graphics renderer is closed.');
      if (active)
        throw new Error('The graphics renderer already has a pending frame.');
      const { width, height, frame, durationFrames } = request.timing;
      if (frame < 0 || frame >= durationFrames)
        throw new RangeError(
          'Requested source frame is outside the composition.',
        );
      const started = profile ? performance.now() : 0;
      const key = JSON.stringify([
        bundle.key,
        request.raster,
        density,
        width,
        height,
        (bundle.template && preparedTemplateKey) || request.props,
      ]);
      const keyReady = profile ? performance.now() : 0;
      const limit = AbortSignal.timeout(
        surfaces.has(key) ? frameTimeout : 2 * startTimeout + frameTimeout,
      );
      const controller = signal ? AbortSignal.any([signal, limit]) : limit;
      controller.throwIfAborted();
      active = true;
      const requestId = ++serial;
      const abort = () => {
        void close().catch(() => {});
      };
      controller.addEventListener('abort', abort, { once: true });
      try {
        const reusedSurface = surfaces.has(key);
        const current = await surface(bundle, request, key, density);
        const { page } = current;
        controller.throwIfAborted();
        const surfaceReady = profile ? performance.now() : 0;
        const reply = await page.evaluate(
          async ({ request, requestId, profile }) => {
            const completed = await window.renderOpenCutGraphic(
              request,
              requestId,
              profile,
            );
            return profile
              ? { completed, timings: window.openCutGraphicTimings }
              : completed;
          },
          {
            request: current.fixedTemplateProps
              ? { ...request, props: {} }
              : request,
            requestId,
            profile,
          },
        );
        if (
          bundle.version === 2 &&
          (typeof reply === 'object' ? reply.completed : reply) !== requestId
        )
          throw new Error('Chromium returned a stale graphics frame.');
        const captured = profile ? performance.now() : 0;
        const png = await page.screenshot({
          omitBackground: true,
          timeout: frameTimeout,
        });
        if (current.error) throw new Error(current.error);
        if (page.url() !== origin + '/')
          throw new Error('Graphics navigation is disabled.');
        controller.throwIfAborted();
        if (profile)
          process.stderr.write(
            JSON.stringify({
              event: 'graphics-benchmark',
              frame: request.timing.frame,
              reusedSurface,
              surfaceKeyMs: keyReady - started,
              surfaceMs: surfaceReady - keyReady,
              frameRoundTripMs: captured - surfaceReady,
              screenshotMs: performance.now() - captured,
              ...(typeof reply === 'object' ? reply.timings : undefined),
            }) + '\n',
          );
        return png;
      } catch (cause) {
        await close().catch(() => {});
        if (budgetError) throw budgetError;
        signal?.throwIfAborted();
        if (limit.aborted)
          throw new Error('Graphics frame timed out.', { cause });
        throw new Error(
          `Chromium graphics render failed: ${view?.error ?? graphicsDiagnostics(bundle.sourceMap)(cause)}`,
          { cause },
        );
      } finally {
        controller.removeEventListener('abort', abort);
        active = false;
      }
    },
  };
}
