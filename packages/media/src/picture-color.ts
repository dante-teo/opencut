import { sourceColorMatrix } from '@opencut/shared';
import { nativeKernels } from './native-kernels.js';
import type { ImageIcc, MediaStream } from './probe.js';

export const pictureColor = Object.freeze({
  colorRange: 'tv',
  colorSpace: 'bt709',
  colorPrimaries: 'bt709',
  colorTransfer: 'bt709',
  chromaLocation: 'center',
} as const);

/** Use a scale-filter name understood by every supported FFmpeg version. */
export function pictureInputMatrix(
  ...source: Parameters<typeof sourceColorMatrix>
) {
  const matrix = sourceColorMatrix(...source);
  return matrix === 'bt470bg' ? 'bt601' : matrix;
}

export function inspectPictureColor(
  path: string,
  video: MediaStream,
  imageIcc?: ImageIcc,
) {
  const issue = nativeKernels().pictureColorIssue(
    video.hasHdrMetadata ?? false,
    video.colorTransfer,
    video.colorPrimaries,
    video.colorSpace,
  );
  return {
    path,
    stream: video.index,
    primaries: video.colorPrimaries ?? null,
    transfer: video.colorTransfer ?? null,
    matrix: video.colorSpace ?? null,
    range: video.colorRange ?? null,
    chromaLocation: video.chromaLocation ?? null,
    workingInputMatrix: issue
      ? null
      : pictureInputMatrix(
          video.colorSpace,
          video.width ?? 0,
          video.height ?? 0,
          video.codec,
        ),
    ...(issue && { issue }),
    ...(imageIcc && {
      imageIcc,
      stillColorHandling: issue
        ? 'unsupported-stream-color'
        : 'assumed-bt709-rgb',
      ...(imageIcc.status === 'embedded' || imageIcc.status === 'unreadable'
        ? {
            diagnostic:
              imageIcc.status === 'embedded'
                ? `OpenCut does not apply the embedded ICC profile${imageIcc.description ? ` '${imageIcc.description}'` : ''} in '${path}'. Convert a working copy with a color-managed tool to BT.709 SDR and point the timeline to that copy.`
                : `OpenCut could not read the embedded ICC metadata in '${path}'. Verify the source profile and convert a working copy to BT.709 SDR before rendering.`,
          }
        : {}),
    }),
  };
}

export function pictureColorDiagnostic(
  color: ReturnType<typeof inspectPictureColor>,
) {
  return `OpenCut cannot convert ${color.issue === 'hdr' ? 'HDR' : 'wide-gamut'} picture in '${color.path}' (stream ${color.stream}, ${color.primaries ?? 'untagged'}/${color.transfer ?? 'untagged'}/${color.matrix ?? 'untagged'}). Convert the source to BT.709 SDR before rendering.`;
}
