import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { link, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import { z } from 'zod';
import {
  type LibraryAsset,
  assetId,
  inside,
  libraryAsset,
  readJson,
  digest,
} from './studio.js';
import { directoryIn, withProjectWrite } from './studio-storage.js';
import {
  fingerprintFile,
  hashJson,
  writeCheckpoint,
} from './video-integrity.js';

const receipt = z.strictObject({
  id: assetId,
  asset: libraryAsset,
  compressed: digest,
  bytes: z.int().positive(),
  created: z.number().positive(),
  inputs: z.record(z.string(), digest),
});
export type Archive = z.infer<typeof receipt>;
export async function verifyFile(root: string, path: string, hash: string) {
  const file = inside(root, path);
  const info = lstatSync(file);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (await fingerprintFile(file)).sha256 !== hash
  )
    throw new Error('Unverified or linked file: ' + path);
  return file;
}
async function verifyStream(path: string, bytes: number, hash: string) {
  const digest = createHash('sha256');
  let count = 0;
  await pipeline(
    createReadStream(path),
    createGunzip(),
    new Writable({
      write(chunk: Buffer, _encoding, next) {
        count += chunk.length;
        digest.update(chunk);
        next(
          count > bytes ? new Error('Archive exceeds receipt size') : undefined,
        );
      },
    }),
  );
  if (count !== bytes || digest.digest('hex') !== hash)
    throw new Error('Restored media differs from the original.');
}
export async function archiveSource(
  root: string,
  id: string,
  asset: LibraryAsset,
  inputs: Record<string, string>,
) {
  const storage = directoryIn(root, 'archives');
  const source = await verifyFile(root, asset.path, asset.managed!.sha256);
  const bytes = lstatSync(source).size;
  const temporary = join(storage, randomUUID() + '.tmp');
  try {
    await pipeline(
      createReadStream(source),
      createGzip(),
      createWriteStream(temporary, { flags: 'wx', flush: true }),
    );
    await verifyStream(temporary, bytes, asset.managed!.sha256);
    const compressed = (await fingerprintFile(temporary)).sha256;
    const record = {
      id,
      asset,
      compressed,
      bytes,
      created: Date.now(),
      inputs,
    };
    const key = hashJson(record);
    await link(temporary, join(storage, key + '.gz'));
    writeFileSync(join(storage, key + '.json'), JSON.stringify(record), {
      flag: 'wx',
      flush: true,
    });
    return key;
  } finally {
    if (existsSync(temporary)) await unlink(temporary);
  }
}
export async function verifyArchive(root: string, key: string) {
  digest.parse(key);
  const file = inside(root, 'archives/' + key + '.json');
  const record = receipt.parse(readJson(file));
  if (
    !record.asset.managed ||
    hashJson(record) !== key ||
    lstatSync(file).nlink !== 1
  )
    throw new Error('Archive receipt mismatch: ' + key);
  const archive = await verifyFile(
    root,
    'archives/' + key + '.gz',
    record.compressed,
  );
  await verifyStream(archive, record.bytes, record.asset.managed.sha256);
  return { record, archive, file };
}
export async function verifyRebuildInput(
  root: string,
  path: string,
  sha: string,
) {
  if (existsSync(join(root, path))) {
    if ((await fingerprintFile(inside(root, path))).sha256 === sha) return;
  } else if (path.startsWith('sources/')) {
    for (const name of readdirSync(inside(root, 'archives'))) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const entry = receipt.parse(readJson(inside(root, 'archives/' + name)));
      if (entry.asset.path !== path || entry.asset.managed?.sha256 !== sha)
        continue;
      await verifyArchive(root, name.slice(0, -5));
      return;
    }
  }
  throw new Error('Archived dependency changed or unavailable: ' + path);
}
export async function restoreArchive(directory: string, key: string) {
  return withProjectWrite(directory, async (root) => {
    const { archive, record } = await verifyArchive(root, key);
    const path = inside(root, 'assets/' + record.id + '.json');
    const item = libraryAsset.parse(readJson(path));
    if (hashJson(item) !== hashJson(record.asset))
      throw new Error('Catalog entry changed since archival.');
    for (const [name, sha] of Object.entries(record.inputs)) {
      await verifyRebuildInput(root, name, sha);
    }
    const temporary = join(directoryIn(root, 'sources'), randomUUID() + '.tmp');
    try {
      await pipeline(
        createReadStream(archive),
        createGunzip(),
        createWriteStream(temporary, { flags: 'wx', flush: true }),
      );
      if ((await fingerprintFile(temporary)).sha256 !== item.managed!.sha256)
        throw new Error('Restore verification failed.');
      await link(temporary, join(root, item.path));
    } finally {
      if (existsSync(temporary)) await unlink(temporary);
    }
    await verifyFile(root, item.path, item.managed!.sha256);
    await writeCheckpoint(path, {
      ...item,
      managed: { ...item.managed, edited: Date.now() },
    });
    return { restored: record.id, path: item.path };
  });
}
