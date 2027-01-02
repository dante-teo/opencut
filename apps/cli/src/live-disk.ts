import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

const header = 40;
const maximum = 32 * 1024 ** 2;
const digest = (key: string, data: Uint8Array) =>
  createHash('sha256').update(key).update(data).digest();

export function liveDisk(directory: string, limit: number) {
  const enabled = Number.isSafeInteger(limit) && limit > header;
  async function fits(size: number) {
    let bytes = size;
    for (const name of await readdir(directory)) {
      if (!/^[a-f0-9]{64}\.section$/.test(name)) continue;
      bytes += (await lstat(join(directory, name))).size;
      if (bytes > limit) return false;
    }
    return true;
  }
  return {
    async restore(key: string, output: string) {
      if (!enabled || !/^[a-f0-9]{64}$/.test(key)) return;
      const path = join(directory, key + '.section');
      try {
        const file = await lstat(path);
        if (
          !file.isFile() ||
          file.size <= header ||
          file.size > Math.min(limit, maximum)
        )
          return;
        const data = await readFile(path);
        if (
          data.length !== file.size ||
          !digest(key, data.subarray(32)).equals(data.subarray(0, 32))
        )
          return;
        const width = data.readUInt32LE(32),
          height = data.readUInt32LE(36);
        if (!width || !height || width > 1920 || height > 1920) return;
        await writeFile(output, data.subarray(header), {
          flag: 'wx',
          mode: 0o600,
        });
        const now = new Date();
        await utimes(path, now, now).catch(() => {});
        return { width, height };
      } catch {
        return;
      }
    },
    async store(
      key: string,
      path: string,
      size: { width: number; height: number },
    ) {
      if (!enabled || !/^[a-f0-9]{64}$/.test(key)) return;
      const temp = join(directory, randomUUID() + '.part');
      try {
        const file = await stat(path);
        if (!file.size || file.size + header > Math.min(limit, maximum)) return;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if (!(await fits(file.size + header))) return;
        const dimensions = Buffer.alloc(8);
        dimensions.writeUInt32LE(size.width);
        dimensions.writeUInt32LE(size.height, 4);
        const data = Buffer.concat([dimensions, await readFile(path)]);
        await writeFile(temp, Buffer.concat([digest(key, data), data]), {
          flag: 'wx',
          mode: 0o600,
        });
        await rename(temp, join(directory, key + '.section'));
      } catch {
        await rm(temp, { force: true }).catch(() => {});
      }
    },
  };
}
