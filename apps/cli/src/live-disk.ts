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

// One atomic record per section. Eviction can never remove session media,
// since a hit is copied to a new private file before the service admits it.
const header = 40;
const maximum = 32 * 1024 ** 2;
const digest = (key: string, data: Uint8Array) =>
  createHash('sha256').update(key).update(data).digest();

export function liveDisk(directory: string, limit: number) {
  const enabled = Number.isSafeInteger(limit) && limit > header;
  async function trim() {
    const records = [];
    let bytes = 0;
    for (const name of await readdir(directory)) {
      if (/^[a-f0-9-]{36}\.part$/.test(name)) {
        const path = join(directory, name);
        const file = await lstat(path).catch(() => null);
        if (file?.isFile() && Date.now() - file.mtimeMs > 86400000)
          await rm(path, { force: true });
        continue;
      }
      if (!/^[a-f0-9]{64}\.section$/.test(name)) continue;
      const path = join(directory, name);
      const file = await lstat(path).catch(() => null);
      if (!file?.isFile()) continue;
      bytes += file.size;
      records.push({ path, size: file.size, used: file.mtimeMs });
    }
    let count = records.length;
    for (const record of records.sort((a, b) => a.used - b.used)) {
      if (bytes <= limit && count <= 512) break;
      count--;
      await rm(record.path, { force: true });
      bytes -= record.size;
    }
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
        const dimensions = Buffer.alloc(8);
        dimensions.writeUInt32LE(size.width);
        dimensions.writeUInt32LE(size.height, 4);
        const data = Buffer.concat([dimensions, await readFile(path)]);
        await writeFile(temp, Buffer.concat([digest(key, data), data]), {
          flag: 'wx',
          mode: 0o600,
        });
        await rename(temp, join(directory, key + '.section'));
        await trim();
      } catch {
        // A full, unavailable or read-only cache cannot prevent playback.
        await rm(temp, { force: true }).catch(() => {});
      }
    },
  };
}
