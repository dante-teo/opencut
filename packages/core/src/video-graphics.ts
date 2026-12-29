import { errorMessage, type GraphicScene } from '@opencut/shared';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import * as Media from '@opencut/media';
import {
  externalGraphicsBackend,
  graphicSurface,
  resolveGraphicProps,
  validateAnimationProps,
  type GraphicAssetDefinition,
  type GraphicProps,
} from './video-graphics-contract.js';
import {
  assertSourceIdentity,
  identifyVideoInput,
  videoInputIdentity,
} from './video-input.js';
import type { VideoInput, RecordVideoInput } from './video-input.js';
import { authoredFrameRate, frameTime, type FrameRate } from './time.js';
import { createPresetScene } from './scene-presets.js';
import { validateSceneResources, walkScene } from './graphic-scene-schema.js';
import {
  readLottieClock,
  validateGlb,
  validateThreeResources,
} from './graphic-adapter-inputs.js';
import { hashJson } from './video-integrity.js';
import type { MediaAsset, ProjectSettings } from './project.js';
import {
  definitionLoadError,
  VideoDefinitionError,
} from './video-definition.js';
import type { ParsedVideoDefinition } from './video-definition.js';

export async function compileVideoGraphics(
  path: string,
  { assets = {}, canvas, tracks }: ParsedVideoDefinition,
  record?: RecordVideoInput,
  signal?: AbortSignal,
  packaged?: ReadonlyMap<
    string,
    Extract<Media.GraphicBundle, { renderer: 'react' }>
  >,
) {
  const { frameRate, ...settings } = canvas;
  const rate = authoredFrameRate(frameRate);
  const graphics = new Map<string, CompiledGraphic>();
  let bundleBytes = 0;
  for (const id of Object.keys(assets).sort()) {
    const asset = assets[id]!;
    if (asset.kind !== 'graphic') continue;
    const compiled = await compileGraphic(
      id,
      asset,
      path,
      { ...settings, frameRate: rate },
      record,
      signal,
      packaged?.get(id),
    );
    bundleBytes += graphicBundleSize(compiled.bundle);
    if (bundleBytes > 128 * 1024 * 1024)
      throw new VideoDefinitionError(
        'Compiled graphics exceed the 128 MiB project limit.',
      );
    graphics.set(id, compiled);
  }
  const validate = async (
    id: string,
    location: string,
    overrides?: GraphicProps,
  ) => {
    const source = graphics.get(id);
    if (source?.bundle.renderer !== 'react') return;
    const asset = assets[id];
    const props = resolveGraphicProps(source.react?.props, overrides);
    try {
      if (
        asset?.kind === 'graphic' &&
        asset.renderer === 'react' &&
        asset.animation
      )
        validateAnimationProps(asset.animation.parameters ?? {}, props);
      if (source.bundle.template)
        await Media.validateGraphicTemplate(source.bundle.template, props);
    } catch (cause) {
      throw new VideoDefinitionError(
        `${location}.props: ${errorMessage(cause)}`,
        { cause },
      );
    }
  };
  for (const id of graphics.keys()) await validate(id, `assets.${id}`);
  for (const [i, track] of tracks.entries())
    for (const [j, clip] of track.clips.entries())
      if ('asset' in clip && 'props' in clip && clip.props)
        await validate(clip.asset, `tracks.${i}.clips.${j}`, clip.props);
  return graphics;
}

function graphicBundleSize(bundle: Media.GraphicBundle) {
  if (bundle.renderer === 'external') return 0;
  const parts =
    bundle.renderer === 'react'
      ? [
          bundle.js,
          bundle.css,
          bundle.sourceMap ?? '',
          ...Object.values(bundle.notices ?? {}),
          ...Object.values(bundle.resources),
        ]
      : [bundle.svg, ...Object.values(bundle.fonts ?? {})];
  return parts.reduce((bytes, part) => bytes + Buffer.byteLength(part), 0);
}

export interface CompiledGraphic {
  path: string;
  asset: MediaAsset;
  surface: { width: number; height: number };
  scene?: GraphicScene;
  react?: {
    durationFrames: number;
    staticRanges?: NonNullable<Media.GraphicLayer['staticRanges']>;
    props: GraphicProps | undefined;
    sampling?: 'exact';
    motionBlur?: NonNullable<Media.GraphicLayer['motionBlur']>;
    audioAnalysis?: NonNullable<Media.GraphicLayer['audioAnalysis']>;
    mediaFrames?: Readonly<
      Record<string, { asset: string; offset?: FrameRate | undefined }>
    >;
  };
  bundle: Media.GraphicBundle;
  inputs: readonly VideoInput[];
}

export type CompiledGraphics = ReadonlyMap<string, CompiledGraphic>;

export function graphicBundleKeys(graphics: CompiledGraphics) {
  return Array.from(graphics, ([id, { bundle }]) => [id, bundle.key] as const);
}

export function graphicLayer(
  { bundle, surface, react }: CompiledGraphic,
  rate: FrameRate,
  overrides?: GraphicProps,
  mapMedia?: (asset: string) => { path: string; identity: string },
): Media.GraphicLayer {
  const props = react && resolveGraphicProps(react.props, overrides);
  const mediaFrames =
    react?.mediaFrames &&
    mapMedia &&
    Object.fromEntries(
      Object.entries(react.mediaFrames).map(([name, { asset, offset }]) => [
        name,
        { ...mapMedia(asset), offset },
      ]),
    );
  const external = bundle.renderer === 'external';
  const provider =
    external || (bundle.renderer === 'react' && bundle.adapter === 'provider');
  return {
    ...surface,
    ...(external && { external: true }),
    ...(provider && { provider: true }),
    key: hashJson([
      bundle.key,
      surface.width,
      surface.height,
      react?.durationFrames,
      rate,
      props,
      ...(react?.sampling ? [react.sampling, react.motionBlur] : []),
      ...(mediaFrames ? ['exact-media-frame-pts', mediaFrames] : []),
      ...(react?.staticRanges ? ['static-range-v1', react.staticRanges] : []),
    ]),
    bundleKey: bundle.key,
    ...(react && { durationFrames: react.durationFrames }),
    ...(react?.staticRanges && { staticRanges: react.staticRanges }),
    ...(props && { props }),
    ...(mediaFrames && { mediaFrames }),
    ...(react?.sampling && { sampling: react.sampling }),
    ...(react?.motionBlur && { motionBlur: react.motionBlur }),
    ...(react?.audioAnalysis && { audioAnalysis: react.audioAnalysis }),
  };
}

const maxFileBytes = 32 * 1024 * 1024;
const maxGraphBytes = 64 * 1024 * 1024;

export function describeGraphicAsset(
  id: string,
  definition: GraphicAssetDefinition,
  definitionPath: string,
  rate: FrameRate,
  surface?: CompiledGraphic['surface'],
): MediaAsset {
  const duration =
    definition.renderer !== 'svg'
      ? frameTime(definition.durationFrames, rate)
      : undefined;
  return {
    id,
    name: definition.name ?? id,
    ...(duration && { duration }),
    file: {
      type: 'relative',
      path: definition.path ?? basename(definitionPath),
    },
    mediaTypes: ['video'],
    metadata: {
      kind: 'graphic',
      width: surface?.width ?? null,
      height: surface?.height ?? null,
      formatName: definition.renderer,
      durationSeconds: duration
        ? duration.numerator / duration.denominator
        : null,
      frameRate: duration && surface ? rate.numerator / rate.denominator : null,
      frameRateRatio:
        duration && surface ? `${rate.numerator}/${rate.denominator}` : null,
      hasAudio: false,
      audioCodec: null,
      videoCodec: null,
    },
  };
}

export async function compileGraphic(
  id: string,
  definition: GraphicAssetDefinition,
  definitionPath: string,
  canvas: ProjectSettings,
  record?: RecordVideoInput,
  signal?: AbortSignal,
  packaged?: Extract<Media.GraphicBundle, { renderer: 'react' }>,
): Promise<CompiledGraphic> {
  const directory = dirname(definitionPath);
  const path = definition.path
    ? resolve(directory, definition.path)
    : definitionPath;
  const inputs = new Map<string, VideoInput>();
  const pending = new Map<string, Promise<Buffer>>();
  let totalBytes = 0;
  function read(file: string, runtime = false) {
    let result = pending.get(file);
    if (!result) {
      result = capture(file, runtime);
      pending.set(file, result);
    }
    return result;
  }

  function identify(path: string, kind: VideoInput['kind']) {
    const input = identifyVideoInput(path, kind);
    if (!inputs.has(path)) {
      inputs.set(path, input);
      record?.(input);
    }
    return input.identity;
  }

  async function capture(file: string, runtime: boolean) {
    signal?.throwIfAborted();
    const kind = runtime ? 'graphic-runtime' : 'graphic';
    const identity = identify(file, kind);
    const target = await realpath(file);
    identify(target, kind);
    const fd = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await fd.stat({ bigint: true });
      const observed = Media.fileIdentity(info);
      if (observed !== identity)
        throw new Media.SourceChangedError(
          file,
          'graphics capture',
          identity,
          observed,
        );
      const size = Number(info.size);
      if (
        !identity ||
        !size ||
        size > maxFileBytes ||
        totalBytes + size > maxGraphBytes ||
        inputs.size > 1024
      )
        throw new Error(
          `Cannot capture graphics dependency '${file}' within the graphics input limits.`,
        );
      totalBytes += size;
      const bytes = await Media.readFilePrefix(fd, size, signal);
      if (bytes.length !== size)
        throw new Media.SourceChangedError(file, 'graphics capture', identity);
      const paths = new Set([file, target]);
      for (const path of paths) {
        assertSourceIdentity(path, identity, 'graphics capture');
      }
      const fingerprint = {
        identity,
        bytes: size,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
      for (const path of paths) {
        const input = inputs.get(path)!;
        if (input.identity === identity) {
          const captured = { ...input, fingerprint };
          inputs.set(path, captured);
          record?.(captured);
        }
      }
      return bytes;
    } finally {
      await fd.close();
    }
  }

  async function compileBundle(
    width: number,
    height: number,
    scene: GraphicScene | undefined,
  ): Promise<Media.GraphicBundle> {
    if (definition.renderer === 'svg') {
      const entry = await read(path);
      const fonts = Object.fromEntries(
        await Promise.all(
          Object.entries(definition.fonts ?? {}).map(async ([name, file]) => [
            name,
            await read(resolve(directory, file)),
          ]),
        ),
      );
      return {
        ...(await Media.compileStaticSvg(entry, width, height, fonts)),
        renderer: 'svg',
      };
    }
    const resources = Object.fromEntries(
      Object.entries(definition.resources ?? {}).map(([name, file]) => [
        name,
        resolve(directory, file),
      ]),
    );
    if (definition.renderer === 'external') {
      const runtime = process.env.OPENCUT_FRAME_RUNTIME ?? '';
      for (const file of [path, ...Object.values(resources)]) {
        if (!identify(file, 'graphic'))
          throw new Error(`Missing external renderer input '${file}'.`);
        identify(await realpath(file), 'graphic');
      }
      const files: [string, string][] = [...inputs.values()].map((input) => [
        input.path,
        input.identity!,
      ]);
      if (isAbsolute(runtime)) {
        const identity = identify(runtime, 'graphic-runtime');
        if (identity) files.push([runtime, identity]);
      }
      const key = hashJson([
        externalGraphicsBackend,
        runtime,
        directory,
        path,
        resources,
        files,
      ]);
      return {
        renderer: 'external',
        key,
        runtime,
        directory,
        path,
        resources,
        inputs: files,
      };
    }
    let builtin: Media.BuiltinGraphic | undefined;
    const declared = definition.resources ?? {};
    switch (definition.renderer) {
      case 'provider':
        builtin = { kind: 'provider', path };
        break;
      case 'scene': {
        if (!scene) throw new Error('Missing normalized graphic scene.');
        validateSceneResources(scene, declared, definition.mediaFrames);
        if (
          Object.keys(definition.mediaFrames ?? {}).some((id) =>
            Object.hasOwn(declared, id),
          )
        )
          throw new Error(
            'Static resources and media-frame aliases must use distinct IDs.',
          );
        for (const node of walkScene(scene.children))
          if (node.type === 'audio' && !definition.audioAnalysis)
            throw new Error(
              `Scene node '${node.id}' requires audioAnalysis on its graphic asset.`,
            );
        builtin = { kind: 'scene', scene };
        break;
      }
      case 'template':
        builtin = { kind: 'template', name: definition.template };
        break;
      case 'lottie': {
        if (Object.hasOwn(resources, '__opencut_asset'))
          throw new Error('Reserved resource ID __opencut_asset.');
        resources.__opencut_asset = path;
        builtin = {
          kind: 'lottie',
          clock: readLottieClock(await read(path)),
          range: definition.outOfRange ?? 'hold',
        };
        break;
      }
      case 'three': {
        validateThreeResources(definition.scene, !!definition.path, declared);
        const aliases = Object.keys(definition.mediaFrames ?? {});
        const input = definition.scene.shader?.input;
        if (
          aliases.length !== (input ? 1 : 0) ||
          (input && aliases[0] !== input)
        )
          throw new Error(
            'The shader input must match the single declared media-frame alias.',
          );
        if (definition.path) {
          if (Object.hasOwn(resources, '__opencut_asset'))
            throw new Error('Reserved resource ID __opencut_asset.');
          resources.__opencut_asset = path;
          validateGlb(
            await read(path),
            definition.scene.model?.animation?.name,
          );
        }
        builtin = { kind: 'three', scene: definition.scene };
        break;
      }
    }
    const bundle = await Media.compileReactGraphic(
      path,
      resources,
      read,
      signal,
      record && ((file) => record(identifyVideoInput(file, 'graphic'))),
      builtin,
      definition.renderer === 'react' && definition.animation
        ? { root: directory, seed: definition.animation.seed ?? 0 }
        : undefined,
    );
    return { ...bundle, renderer: 'react' };
  }

  try {
    const { width, height } = graphicSurface(definition, canvas);
    if (
      definition.renderer === 'react' &&
      definition.animation &&
      (definition.sampling || definition.motionBlur)
    )
      throw new Error(
        'Anime.js compositions sample whole source frames. Exact sampling and motion blur are unavailable.',
      );
    const exact =
      definition.renderer === 'external' ||
      definition.renderer === 'provider' ||
      definition.renderer === 'scene' ||
      definition.renderer === 'three' ||
      definition.renderer === 'lottie' ||
      (definition.renderer === 'react' && definition.sampling === 'exact');
    const motionBlur =
      'motionBlur' in definition ? definition.motionBlur : undefined;
    if (definition.renderer === 'three' && width * height > 1920 * 1080)
      throw new Error('Three.js surfaces are limited to 2,073,600 pixels.');
    if (motionBlur && (!exact || width * height > 1920 * 1080))
      throw new Error(
        'Motion blur requires exact sampling on a surface of at most 2,073,600 pixels.',
      );
    const scene =
      definition.renderer !== 'scene'
        ? undefined
        : 'preset' in definition.scene
          ? createPresetScene(definition.scene.preset, { width, height })
          : definition.scene;
    const bundle = packaged ?? (await compileBundle(width, height, scene));
    for (const { path, identity, fingerprint } of inputs.values()) {
      const observed = videoInputIdentity(path);
      if (observed !== identity) {
        const error = new Media.SourceChangedError(
          path,
          'graphics compilation',
          identity,
          observed,
        );
        await error.compareContent(fingerprint, signal);
        throw error;
      }
    }
    return {
      path,
      bundle,
      surface: { width, height },
      ...(scene && { scene }),
      ...(definition.renderer !== 'svg' && {
        react: {
          durationFrames: definition.durationFrames,
          props: 'props' in definition ? definition.props : undefined,
          ...(definition.renderer === 'react' &&
            definition.staticRanges && {
              staticRanges: definition.staticRanges,
            }),
          ...(exact && { sampling: 'exact' as const }),
          ...(motionBlur && { motionBlur }),
          ...('mediaFrames' in definition &&
            definition.mediaFrames && { mediaFrames: definition.mediaFrames }),
          ...('audioAnalysis' in definition &&
            definition.audioAnalysis && {
              audioAnalysis: definition.audioAnalysis,
            }),
        },
      }),
      inputs: [...inputs.values()],
      asset: describeGraphicAsset(
        id,
        definition,
        definitionPath,
        canvas.frameRate,
        { width, height },
      ),
    };
  } catch (cause) {
    signal?.throwIfAborted();
    throw definitionLoadError(
      `assets.${id}.${definition.renderer} (${path})`,
      cause,
    );
  }
}
