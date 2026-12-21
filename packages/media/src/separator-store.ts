import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, mkdtemp, open, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pinnedSeparators, type PinnedSeparator } from './separation.js';

export function separatorPath(id: string) {
  if (id === 'bandit-v2')
    return join(homedir(), '.eluate', 'models', 'checkpoint-multi.ckpt');
  if (id === 'htdemucs') {
    const home = process.env.TORCH_HOME;
    if (!home || !isAbsolute(home))
      throw new Error('UNAVAILABLE: No absolute authorized TORCH_HOME.');
    return join(home, 'hub', 'checkpoints', '955717e8-8726e21a.th');
  }
  if (!/^[a-z][a-z0-9_-]{0,62}$/.test(id))
    throw new Error('INVALID_REQUEST: Unsafe model identifier.');
  return join(homedir(), '.opencut', 'models', id, 'checkpoint');
}

export function separatorStore(
  id: string,
  registry: readonly PinnedSeparator[] = pinnedSeparators,
) {
  const model = registry.find((item) => item.id === id);
  if (!model || !/^[a-f0-9]{64}$/.test(model.sha256))
    throw new Error('UNAVAILABLE: No trusted model pin.');
  const path = separatorPath(id);
  const expected = model.sha256;
  async function verify(file: string, signal?: AbortSignal, stage?: string) {
    signal?.throwIfAborted();
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size <= 0 || info.size > 1073741824)
        return false;
      const staged = stage ? await open(stage, 'wx', 0o600) : undefined;
      try {
        const hash = createHash('sha256');
        for await (const chunk of handle.createReadStream({
          autoClose: false,
          end: info.size - 1,
        })) {
          signal?.throwIfAborted();
          hash.update(chunk as Buffer);
          if (staged) await staged.writeFile(chunk as Buffer);
        }
        const after = await handle.stat();
        return (
          after.ctimeMs === info.ctimeMs && hash.digest('hex') === expected
        );
      } finally {
        await staged?.close();
      }
    } finally {
      await handle.close();
    }
  }
  async function inspect(signal?: AbortSignal) {
    let status: 'verified' | 'invalid' | 'missing' | 'unreadable';
    try {
      status = (await verify(path, signal)) ? 'verified' : 'invalid';
    } catch (error) {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      status =
        code === 'ENOENT'
          ? 'missing'
          : code === 'ELOOP'
            ? 'invalid'
            : 'unreadable';
    }
    return { path, model, status };
  }
  return {
    inspect,
    async install(
      source: string,
      options: { signal?: AbortSignal; allowNonCommercial?: boolean } = {},
    ) {
      if (model.commercial === 'non-commercial' && !options.allowNonCommercial)
        throw new Error('UNSUPPORTED: Non-commercial checkpoint.');
      const current = await inspect(options.signal);
      if (current.status === 'verified') return current;
      if (current.status !== 'missing')
        throw new Error(
          'MODEL_INVALID: Existing checkpoint cannot be replaced.',
        );
      if (!isAbsolute(source))
        throw new Error('MODEL_INVALID: Checkpoint digest mismatch.');
      const parent = dirname(path);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const scratch = await mkdtemp(join(parent, '.install-'));
      try {
        const staged = join(scratch, 'checkpoint');
        if (!(await verify(source, options.signal, staged)))
          throw new Error('MODEL_INVALID: Checkpoint digest mismatch.');
        if (!(await verify(staged, options.signal)))
          throw new Error('MODEL_INVALID: Checkpoint changed during install.');
        options.signal?.throwIfAborted();
        await link(staged, path);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      return inspect(options.signal);
    },
    async remove() {
      try {
        await unlink(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
  };
}
