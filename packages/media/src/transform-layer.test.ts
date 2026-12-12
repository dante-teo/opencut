import { PassThrough } from 'node:stream';
import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { startPictureCodec } from './media-engine.js';
import { stageTransformLayer } from './transform-layer.js';

vi.mock('./media-engine.js', () => ({ startPictureCodec: vi.fn() }));
vi.mock('./picture-backend.js', () => ({ useRustPicture: () => true }));

it('lets a transform run past ten minutes and stops both codecs on a stall', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const decoded = new PassThrough();
    const encoded = new PassThrough();
    const ready = once(decoded, 'ready');
    const stopped: string[] = [];
    vi.mocked(startPictureCodec).mockImplementation((_args, signal, decode) => {
      const closed = new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            stopped.push(decode ? 'decoder' : 'encoder');
            if (decode) decoded.destroy();
            resolve();
          },
          { once: true },
        );
      });
      if (decode) decoded.emit('ready');
      return {
        child: Object.assign(new ChildProcess(), {
          stdin: encoded,
          stdout: decoded,
        }),
        closed,
      };
    });
    const result = stageTransformLayer(
      {
        width: 16,
        height: 16,
        rate: { numerator: 30, denominator: 1 },
        startFrame: 0,
        frameCount: 4,
        visual: { fit: 'cover' },
        source: {
          kind: 'media',
          path: 'synthetic.mp4',
          stream: 0,
          width: 16,
          height: 16,
          aspect: 1,
          matrix: 'bt601',
          sampling: { filter: 'null' },
        },
      },
      'unused.nut',
    );
    const failure = result.catch((error) => error);
    await Promise.race([ready, result]);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(300_000);
      const written = once(encoded, 'data');
      decoded.write(Buffer.alloc(16 * 16 * 4));
      await Promise.race([written, result]);
    }
    await vi.advanceTimersByTimeAsync(599_999);
    expect(stopped).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await failure).toMatchObject({
      message: expect.stringContaining('transform stalled'),
    });
    expect(stopped.sort()).toEqual(['decoder', 'encoder']);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
