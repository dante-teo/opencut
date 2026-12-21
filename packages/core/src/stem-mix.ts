import { dirname, resolve } from 'node:path';
import {
  verifyStemWave,
  type StemManifest,
  type VideoTimelineOptions,
} from '@opencut/media';
import type { AudioStage } from './audio-processing.js';
import { failDefinition } from './video-authoring-result.js';

type Settings = Extract<AudioStage, { type: 'stems' }>['settings'];
type Route = NonNullable<
  NonNullable<VideoTimelineOptions['audioClips']>[number]['stemRoute']
>;

export async function resolveStemMix(
  asset: StemManifest,
  settings: Settings,
  definition: string,
  register: (path: string) => void,
  signal?: AbortSignal,
): Promise<Route> {
  const controls = new Map(settings.controls?.map((item) => [item.id, item]));
  for (const id of controls.keys())
    if (!asset.stems.some((stem) => stem.id === id))
      failDefinition(`Unknown stem '${id}'.`);
  const legacy =
    asset.stems.length === 2 &&
    asset.stems[0]?.role === 'voice' &&
    asset.stems[1]?.role === 'accompaniment';
  if (
    !legacy &&
    ((settings.mode ?? 'both') !== 'both' ||
      settings.voiceGainDb ||
      settings.accompanimentGainDb)
  )
    failDefinition('Use stem controls for named stems.');
  const solo = settings.controls?.some((item) => item.solo && !item.removed);
  const manifest = resolve(dirname(definition), settings.manifest);
  const inputs: Route['inputs'] = [];
  const paths = new Set<string>();
  const replacements = new Set<string>();
  for (const stem of asset.stems) {
    const control = controls.get(stem.id);
    const replacement = control?.replacement;
    const path = replacement
      ? resolve(dirname(definition), replacement.path)
      : resolve(dirname(manifest), stem.path);
    if (paths.has(path))
      failDefinition('DUPLICATE_ROUTE: Repeated stem input.');
    paths.add(path);
    let rms = stem.rmsDbfs;
    if (replacement) {
      register(path);
      if (
        replacements.has(replacement.sha256) ||
        replacement.sha256 === asset.sourceSha256 ||
        asset.stems.some(
          (other) =>
            other.id !== stem.id && other.sha256 === replacement.sha256,
        )
      )
        failDefinition(
          'DUPLICATE_ROUTE: Replacement duplicates the original or another stem.',
        );
      replacements.add(replacement.sha256);
      rms = await verifyStemWave(path, replacement.sha256, asset, signal);
    }
    const gain =
      control?.gainDb ??
      (stem.role === 'voice'
        ? settings.voiceGainDb
        : settings.accompanimentGainDb) ??
      0;
    const trim =
      settings.autoMix && rms !== null
        ? Math.max(
            -12,
            Math.min(6, -20 - 10 * Math.log10(asset.stems.length) - rms),
          )
        : 0;
    inputs.push({
      id: stem.id,
      role: stem.role,
      path,
      sha256: replacement?.sha256 ?? stem.sha256,
      gainDb: Math.max(-96, Math.min(24, gain + trim)),
      ...(control?.pan !== undefined && { pan: control.pan }),
      ...(control?.automation && { automation: control.automation }),
      ...(control?.removed && { removed: true }),
      ...((control?.mute || control?.removed || (solo && !control?.solo)) && {
        muted: true,
      }),
      effects: [],
    });
  }
  return {
    manifest,
    manifestId: asset.manifestId,
    mode: settings.mode ?? 'both',
    inputs,
  };
}

export function selectStemMix(
  route: Route,
  ids: readonly string[],
  dry: boolean,
): Route {
  const inputs = route.inputs.filter(
    (input) => ids.includes(input.id) && !input.removed,
  );
  if (!inputs.length || inputs.length !== ids.length)
    failDefinition('Unknown or removed remix stem.');
  return {
    ...route,
    mode: 'both',
    inputs: inputs.map((input) =>
      dry
        ? {
            id: input.id,
            role: input.role,
            path: input.path,
            sha256: input.sha256,
            gainDb: 0,
            effects: [],
          }
        : { ...input, muted: false },
    ),
  };
}

export function sharesAudibleStem(left: Route, right: Route) {
  const audible = (route: Route) =>
    route.inputs.filter(
      (input) =>
        !input.muted && (route.mode === 'both' || input.role === route.mode),
    );
  const hashes = new Set(audible(left).map((input) => input.sha256));
  return audible(right).some((input) => hashes.has(input.sha256));
}
