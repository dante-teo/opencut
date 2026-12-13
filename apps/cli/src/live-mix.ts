import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CompiledVideo } from '@opencut/core/video';
import {
  audioSampleAtFrame,
  renderLivePcm,
  withDefaultRenderBudget,
} from '@opencut/media';

type Plan = Awaited<ReturnType<CompiledVideo['resolveRender']>>;
type Mix = {
  key: string;
  path: string;
  ready: Promise<string | undefined> | undefined;
  prepare: (signal: AbortSignal) => Promise<void>;
};

// One private stereo float mix per session. The scheduler drains both
// render lanes before resolving a revision, so select can retire the old file.
export function liveMix(directory: string, maxTemporaryBytes: number) {
  let current: Mix | undefined;
  return {
    async select(
      key: string | undefined,
      plan: Plan,
      audioComparison: 'before' | 'after' | undefined,
    ) {
      const bytes = audioSampleAtFrame(plan.frameCount, plan.frameRate) * 8;
      const eligible =
        key !== undefined &&
        plan.audioClips.length > 0 &&
        bytes >= 8 * 48000 * 10 &&
        bytes <= Math.min(maxTemporaryBytes / 4, 128 * 1024 ** 2) &&
        !plan.professionalMix &&
        !plan.musicComparison &&
        !plan.audioClips.some(
          (c) =>
            c.vocalMix ||
            c.deliveryMaster ||
            c.stemRoute ||
            c.effects?.length ||
            c.audioBus,
        );
      if (current && (!eligible || current.key !== key)) {
        await rm(current.path, { force: true });
        current = undefined;
      }
      if (!eligible) return;
      const path = current?.path ?? join(directory, randomUUID() + '.f32le');
      // Keep completed work but always prepare from the latest pinned sources.
      current = {
        key,
        path,
        ready: current?.ready,
        async prepare(signal) {
          await renderLivePcm({ ...plan, audioComparison, signal }, path);
          if ((await stat(path)).size !== bytes)
            throw new Error('Incomplete preview mix');
        },
      };
    },
    async read(
      key: string | undefined,
      allowStart: boolean,
      signal: AbortSignal,
    ) {
      const mix = current;
      if (!mix || mix.key !== key) return;
      // Never delay first paint or the short opener for a long mix.
      if (!mix.ready && allowStart) {
        mix.ready = withDefaultRenderBudget(signal, () => mix.prepare(signal), {
          maxTemporaryBytes,
        })
          .then(() => mix.path)
          .catch(async () => {
            await rm(mix.path, { force: true }).catch(() => {});
            if (signal.aborted) mix.ready = undefined;
            // The ordinary audio graph remains available on failure.
            return undefined;
          });
      }
      return mix.ready;
    },
  };
}
