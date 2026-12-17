import { create4K60Delivery, defineVideo } from '@opencut/sdk';
import { cut } from './cut.ts';
export default defineVideo(
  create4K60Delivery(cut(), { nativeSources: ['plate'] }),
);
