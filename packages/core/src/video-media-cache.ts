import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  fileIdentity,
  interpolationSamplePath,
  MediaError,
  SourceChangedError,
} from '@opencut/media';
import { beautyReportSchema } from './beauty-report.js';
import type { BeautyRenderReport } from './beauty-report.js';
import type { MediaMetadata } from '@opencut/media';
import {
  fileLease,
  fingerprintFile,
  hashJson,
  ifPresent,
  missing,
  syncPath,
  writeCheckpoint,
} from './video-integrity.js';
import type { IdentifiedMedia } from './video-input.js';

export type MediaEntry = IdentifiedMedia & {
  sha256: string;
  beauty?: BeautyRenderReport;
  swiftVRTextureWarnings?: number;
  superResolutionFallbackShots?: number;
  interpolationSamples?: { bytes: number; sha256: string };
};
export const mediaStageDirectory = (directory: string, key: string) =>
  join(directory, `.${key}.stage`);

const mediaCacheReceipt = z.strictObject({
  version: z.literal(1),
  key: z.string(),
  bytes: z.int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  metadataSha256: z.string(),
  beauty: beautyReportSchema.optional(),
  beautySha256: z.string().optional(),
  swiftVRTextureWarnings: z.int().nonnegative().optional(),
  superResolutionFallbackShots: z.int().nonnegative().optional(),
  interpolationSamples: z
    .strictObject({
      bytes: z.int().positive(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .optional(),
  metadata: z.custom<Omit<MediaMetadata, 'path'>>(
    (value) =>
      value !== null &&
      typeof value === 'object' &&
      'streams' in value &&
      Array.isArray(value.streams) &&
      !('path' in value),
  ),
});

type MediaReceipt = z.infer<typeof mediaCacheReceipt>;
type ReceiptRequirements = {
  requiresBeauty?: boolean;
  requiresTextureAudit?: false | 'swiftvr' | 'videotoolbox';
  requiresInterpolationSamples?: boolean;
};
type Fingerprint = Awaited<ReturnType<typeof fingerprintFile>>;
export type MediaFingerprint = Pick<Fingerprint, 'identity' | 'sha256'>;
type CacheArtifact = Fingerprint & {
  name: string;
  role: 'cache-media' | 'cache-manifest';
  links: number;
};
type VerifiedMediaEntry = MediaEntry & { artifacts: CacheArtifact[] };
type EncodedMediaEntry = Omit<
  Pick<
    MediaEntry,
    | 'metadata'
    | 'beauty'
    | 'interpolationSamples'
    | 'swiftVRTextureWarnings'
    | 'superResolutionFallbackShots'
  >,
  'interpolationSamples'
> & {
  interpolationSamples?: Fingerprint;
};

const attemptName = /^attempt-[a-zA-Z0-9]{6}$/;
const manifestTemporary =
  /^result\.json\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;

function sameDirectory(before: BigIntStats, current: BigIntStats | undefined) {
  return (
    current?.isDirectory() &&
    current.ino === before.ino &&
    current.dev === before.dev
  );
}

async function removeEmptyDirectory(path: string) {
  return rmdir(path).then(
    () => true,
    (error: unknown) => {
      if (missing(error)) return true;
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ENOTEMPTY' || error.code === 'EEXIST')
      )
        return false;
      throw error;
    },
  );
}

function cacheFileStatus(path: string) {
  return ifPresent(lstat(path, { bigint: true }));
}

/** A damaged receipt cannot authorize recursively removing an entry. */
async function discardMediaDirectory(
  path: string,
  owned: ReadonlySet<string>,
  attempt = false,
) {
  const directory = await cacheFileStatus(path);
  if (!directory) return true;
  if (!directory.isDirectory()) return false;
  const files = new Map<string, BigIntStats>();
  for (const name of await readdir(path)) {
    if (!owned.has(name) && !(attempt && manifestTemporary.test(name)))
      return false;
    const file = join(path, name);
    const artifact = await cacheFileStatus(file);
    if (!artifact) return false;
    const regular = artifact.isFile() && artifact.nlink === 1n;
    const emptyManifest =
      name === 'result.json' &&
      artifact.isDirectory() &&
      (await readdir(file)).length === 0;
    if (!regular && !emptyManifest) return false;
    files.set(name, artifact);
  }
  for (const [name, artifact] of files) {
    if (!sameDirectory(directory, await cacheFileStatus(path))) return false;
    const file = join(path, name);
    const observed = await cacheFileStatus(file);
    if (artifact.isDirectory()) {
      if (
        !sameDirectory(artifact, observed) ||
        !(await removeEmptyDirectory(file))
      )
        return false;
      continue;
    }
    if (
      !observed ||
      observed.nlink !== 1n ||
      fileIdentity(observed) !== fileIdentity(artifact)
    )
      return false;
    await unlink(file);
  }
  if (!sameDirectory(directory, await cacheFileStatus(path))) return false;
  return removeEmptyDirectory(path);
}

async function discardMediaStaging(path: string, owned: ReadonlySet<string>) {
  const directory = await cacheFileStatus(path);
  if (!directory?.isDirectory()) return;
  for (const attempt of await readdir(path)) {
    if (!attemptName.test(attempt)) continue;
    if (!sameDirectory(directory, await cacheFileStatus(path))) return;
    await discardMediaDirectory(join(path, attempt), owned, true);
  }
  if (sameDirectory(directory, await cacheFileStatus(path)))
    await removeEmptyDirectory(path);
}

export async function hasOnlyMediaArtifacts(
  path: string,
  { artifacts }: VerifiedMediaEntry,
) {
  const names = await readdir(path);
  return (
    names.length === artifacts.length &&
    artifacts.every(({ name }) => names.includes(name))
  );
}

export async function materializeMediaEntry(
  directory: string,
  key: string,
  format: string,
  signal: AbortSignal,
  encode: (output: string) => Promise<MediaMetadata | EncodedMediaEntry>,
  requirements: ReceiptRequirements = {},
) {
  const release = await fileLease(
    join(directory, `.lock-${key.slice(0, 2)}.sqlite`),
    signal,
  );
  const staging = mediaStageDirectory(directory, key);
  const filename = `media.${format}`;
  const owned = new Set(['result.json', filename]);
  if (requirements.requiresInterpolationSamples)
    owned.add(interpolationSamplePath(filename));
  if (requirements.requiresTextureAudit)
    for (const extension of ['.cuts', '.filter', '.fallback.mov'])
      owned.add(filename + extension);
  let attempt: string | undefined;
  let complete = false;
  try {
    signal.throwIfAborted();
    const target = join(directory, key);
    const publish = async (
      attempt: string,
      entry: VerifiedMediaEntry,
      reused: boolean,
    ) => {
      if (!(await hasOnlyMediaArtifacts(attempt, entry)))
        throw new MediaError(
          'Recipe cache artifacts changed before publication.',
        );
      for (const artifact of entry.artifacts) {
        const observed = await lstat(join(attempt, artifact.name), {
          bigint: true,
        });
        if (
          observed.nlink !== 1n ||
          fileIdentity(observed) !== artifact.identity
        )
          throw new MediaError(
            'Recipe cache artifacts changed before publication.',
          );
      }
      signal.throwIfAborted();
      await rename(attempt, target);
      await syncPath(directory);
      complete = true;
      return {
        entry: {
          ...entry,
          metadata: { ...entry.metadata, path: join(target, filename) },
        },
        reused,
      };
    };
    const cached = await findMediaEntry(
      directory,
      key,
      format,
      signal,
      requirements,
    );
    if (cached?.directory === target) {
      complete = true;
      return { entry: cached.entry, reused: true };
    }
    if (!(await discardMediaDirectory(target, owned)))
      throw new MediaError(
        `Cannot repair recipe cache entry '${target}' with unowned artifacts. Use a separate recipe cache or move the unowned files before retrying.`,
      );
    if (cached) return await publish(cached.directory, cached.entry, true);
    if (!(await ifPresent(lstat(staging))))
      await mkdir(staging, { mode: 0o700 });
    const stage = await lstat(staging, { bigint: true });
    if (!stage.isDirectory())
      throw new MediaError(
        `Recipe cache staging path '${staging}' is not a directory.`,
      );
    attempt = await mkdtemp(join(staging, 'attempt-'));
    const output = join(attempt, filename);
    const encoded = await encode(output);
    const result = 'metadata' in encoded ? encoded : { metadata: encoded };
    const metadata: Omit<MediaMetadata, 'path'> & { path?: string } = {
      ...result.metadata,
    };
    delete metadata.path;
    const beauty = result.beauty;
    const {
      interpolationSamples,
      superResolutionFallbackShots,
      swiftVRTextureWarnings,
    } = result;
    if (requirements.requiresBeauty && !beauty)
      throw new MediaError(
        'Beauty cache entry is missing its processing report.',
      );
    const media = await fingerprintFile(output, signal);
    const samples = interpolationSamples && interpolationSamplePath(output);
    await syncPath(output);
    if (samples) await syncPath(samples);
    await writeCheckpoint(join(attempt, 'result.json'), {
      version: 1,
      key,
      bytes: media.bytes,
      sha256: media.sha256,
      metadataSha256: hashJson(metadata),
      metadata,
      ...(swiftVRTextureWarnings !== undefined && { swiftVRTextureWarnings }),
      ...(superResolutionFallbackShots !== undefined && {
        superResolutionFallbackShots,
      }),
      ...(beauty && { beauty, beautySha256: hashJson(beauty) }),
      ...(interpolationSamples && {
        interpolationSamples: {
          bytes: interpolationSamples.bytes,
          sha256: interpolationSamples.sha256,
        },
      }),
    } satisfies MediaReceipt);
    const fingerprints = new Map<string, MediaFingerprint>([[output, media]]);
    if (samples && interpolationSamples)
      fingerprints.set(samples, interpolationSamples);
    const entry = await readMediaEntry(attempt, key, format, signal, {
      ...requirements,
      fingerprints,
    });
    if (!entry)
      throw new MediaError(
        'Recipe cache artifacts changed before publication.',
      );
    return await publish(attempt, entry, false);
  } finally {
    try {
      if (complete) await discardMediaStaging(staging, owned);
      else if (attempt) {
        await discardMediaDirectory(attempt, owned, true);
        await removeEmptyDirectory(staging);
      }
    } finally {
      release?.();
    }
  }
}

/** Find validated media without publishing or removing anything. */
export async function findMediaEntry(
  directory: string,
  key: string,
  format: string,
  signal?: AbortSignal,
  requirements: ReceiptRequirements = {},
): Promise<{ directory: string; entry: VerifiedMediaEntry } | undefined> {
  const target = join(directory, key);
  const published = async () => {
    const entry = await readMediaEntry(
      target,
      key,
      format,
      signal,
      requirements,
    );
    return entry && { directory: target, entry };
  };
  const cached = await published();
  if (cached) return cached;

  const staging = mediaStageDirectory(directory, key);
  if (!(await ifPresent(lstat(staging)))?.isDirectory()) return published();
  // A process may have stopped after writing a valid receipt but before publishing.
  const attempts = await readdir(staging).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return [];
  });
  for (const name of attempts) {
    if (!attemptName.test(name)) continue;
    const attempt = join(staging, name);
    const entry = await (async () => {
      const entry = await readMediaEntry(
        attempt,
        key,
        format,
        signal,
        requirements,
      );
      if (entry && (await hasOnlyMediaArtifacts(attempt, entry))) return entry;
    })().catch(async (error: unknown) => {
      // An inspector can race a writer moving the attempt to its final location.
      if (signal?.aborted || (await ifPresent(lstat(attempt)))) throw error;
    });
    if (entry) return { directory: attempt, entry };
  }
  return published();
}

export async function mediaCacheMissReason(directory: string, key: string) {
  return (await ifPresent(lstat(join(directory, key))))
    ? ('entry-invalid' as const)
    : ('entry-missing' as const);
}

/** Version 1 records the primary payload and optionally its interpolation samples. */
export async function readMediaEntry(
  target: string,
  key: string,
  format: string,
  signal?: AbortSignal,
  {
    requiresBeauty = false,
    requiresTextureAudit = false,
    requiresInterpolationSamples = false,
    fingerprints,
  }: ReceiptRequirements & {
    fingerprints?: ReadonlyMap<string, MediaFingerprint>;
  } = {},
): Promise<VerifiedMediaEntry | undefined> {
  const name = `media.${format}`;
  const path = join(target, name);
  const manifest = join(target, 'result.json');
  try {
    const directory = await lstat(target, { bigint: true });
    if (!directory.isDirectory()) return;
    const receiptInfo = await lstat(manifest, { bigint: true });
    const receiptIdentity = fileIdentity(receiptInfo);
    if (!receiptIdentity) return;
    const raw = await readFile(manifest, 'utf8');
    const parsed = mediaCacheReceipt.safeParse(JSON.parse(raw));
    if (!parsed.success) return;
    const receipt = parsed.data;
    const {
      metadata,
      beauty,
      interpolationSamples,
      superResolutionFallbackShots,
      swiftVRTextureWarnings,
    } = receipt;
    if (
      receipt.key !== key ||
      (requiresBeauty && !beauty) ||
      (requiresTextureAudit === 'videotoolbox' &&
        superResolutionFallbackShots === undefined) ||
      (requiresTextureAudit === 'swiftvr' &&
        swiftVRTextureWarnings === undefined) ||
      (requiresInterpolationSamples && !interpolationSamples) ||
      hashJson(metadata) !== receipt.metadataSha256 ||
      (beauty && hashJson(beauty) !== receipt.beautySha256)
    )
      return;
    signal?.throwIfAborted();
    const media = await verifyPayload(name, receipt);
    if (!media) return;
    const artifacts: CacheArtifact[] = [
      media,
      {
        name: 'result.json',
        role: 'cache-manifest',
        identity: receiptIdentity,
        bytes: Number(receiptInfo.size),
        links: Number(receiptInfo.nlink),
        sha256: createHash('sha256').update(raw).digest('hex'),
      },
    ];
    if (interpolationSamples) {
      const samples = await verifyPayload(
        interpolationSamplePath(name),
        interpolationSamples,
      );
      if (!samples) return;
      artifacts.push(samples);
    }
    for (const artifact of artifacts)
      if (
        fileIdentity(
          await lstat(join(target, artifact.name), { bigint: true }),
        ) !== artifact.identity
      )
        return;
    const observed = await lstat(target, { bigint: true });
    if (!sameDirectory(directory, observed)) return;
    signal?.throwIfAborted();
    return {
      metadata: { ...metadata, path },
      identity: media.identity,
      sha256: media.sha256,
      artifacts,
      ...(swiftVRTextureWarnings !== undefined && { swiftVRTextureWarnings }),
      ...(superResolutionFallbackShots !== undefined && {
        superResolutionFallbackShots,
      }),
      ...(beauty && { beauty }),
      ...(interpolationSamples && { interpolationSamples }),
    };
  } catch (error) {
    if (
      !missing(error) &&
      !(error instanceof SyntaxError) &&
      !(error instanceof SourceChangedError) &&
      !(
        error instanceof Error &&
        'code' in error &&
        ['ENOTDIR', 'EISDIR', 'ELOOP'].includes(String(error.code))
      )
    )
      throw error;
  }

  async function verifyPayload(
    filename: string,
    expected: { bytes: number; sha256: string },
  ): Promise<CacheArtifact | undefined> {
    const payload = join(target, filename);
    const info = await lstat(payload, { bigint: true });
    const identity = fileIdentity(info);
    if (!identity || info.size !== BigInt(expected.bytes)) return;
    // Only reuse a hash after reading the receipt and checking the same identity again.
    const known = fingerprints?.get(payload);
    const verified =
      known?.identity === identity && known.sha256 === expected.sha256
        ? { ...known, bytes: expected.bytes }
        : await fingerprintFile(payload, signal);
    if (
      verified.bytes !== expected.bytes ||
      verified.sha256 !== expected.sha256 ||
      verified.identity !== identity
    )
      return;
    return {
      name: filename,
      role: 'cache-media',
      links: Number(info.nlink),
      ...verified,
    };
  }
}
