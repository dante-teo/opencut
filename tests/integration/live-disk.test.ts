import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { liveDisk } from '../../apps/cli/src/live-disk.js';

it('restores private copies across sessions, bounds storage and rejects damaged sections', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'live-test-'));
  try {
    const key = 'a'.repeat(64),
      other = 'b'.repeat(64),
      size = { width: 320, height: 180 };
    const path = join(dir, 'picture'),
      out = join(dir, 'private'),
      record = join(dir, key + '.section');
    await writeFile(path, 'video');
    const first = liveDisk(dir, 80);
    await first.store(key, path, size);
    const second = liveDisk(dir, 80);
    expect(await second.restore(key, out)).toEqual(size);
    const data = await readFile(record);
    data[40] = 0;
    await writeFile(record, data);
    expect(await second.restore(key, path + '-damaged')).toBeUndefined();
    await second.store(key, path, size);
    await utimes(record, 1, 1);
    await second.store(other, path, size);
    await expect(readFile(record)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(out, 'utf8')).toBe('video');
    expect(
      await liveDisk(dir, 0).restore(other, path + '-disabled'),
    ).toBeUndefined();
    expect(await second.restore(other, path + '-enabled')).toEqual(size);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
