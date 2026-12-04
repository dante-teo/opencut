import { sourceColorMatrix } from '@opencut/shared';
import { nativeKernels } from './native-kernels.js';
import type { MediaStream } from './probe.js';

export function inspectPictureColor(path: string, video: MediaStream) {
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
      : sourceColorMatrix(
          video.colorSpace,
          video.width ?? 0,
          video.height ?? 0,
          video.codec,
        ),
    ...(issue && { issue }),
  };
}

export function pictureColorDiagnostic(
  color: ReturnType<typeof inspectPictureColor>,
) {
  return `OpenCut cannot convert ${color.issue === 'hdr' ? 'HDR' : 'wide-gamut'} picture in '${color.path}' (stream ${color.stream}, ${color.primaries ?? 'untagged'}/${color.transfer ?? 'untagged'}/${color.matrix ?? 'untagged'}). Convert the source to BT.709 SDR before rendering.`;
}
