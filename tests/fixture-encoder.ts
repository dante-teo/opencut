import { RenderEncoderProbe } from '../packages/media/src/render-encoder.js';

export const offlineEncoderProbe: Pick<RenderEncoderProbe, 'select'> = {
  select(requested, target, signal) {
    return new RenderEncoderProbe().select(requested, target, signal, true);
  },
};
