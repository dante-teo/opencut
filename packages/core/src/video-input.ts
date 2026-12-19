import { sourceIdentity as videoInputIdentity } from '@opencut/media/source-integrity';
import type { fingerprintSourceFile, MediaMetadata } from '@opencut/media';
export { videoInputIdentity };
export {
  assertSourceIdentity,
  requireSourceIdentity,
  copyVerifiedSource as copyVideoInput,
} from '@opencut/media/source-integrity';

export type VideoInputKind =
  'source' | 'media' | 'font' | 'graphic' | 'graphic-runtime';
export interface VideoInput {
  path: string;
  kind: VideoInputKind;
  identity: string | null;
  fingerprint?: Awaited<ReturnType<typeof fingerprintSourceFile>>;
}

export interface IdentifiedMedia {
  metadata: MediaMetadata;
  identity: string;
}

export type RecordVideoInput = (input: VideoInput) => void;

export function identifyVideoInput(
  path: string,
  kind: VideoInputKind,
): VideoInput {
  return { path, kind, identity: videoInputIdentity(path) };
}
