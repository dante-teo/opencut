import { parentPort, workerData } from 'node:worker_threads';
import { findSourceChange } from '@opencut/media/source-integrity';
import type { VideoParameters } from './video-authoring.js';
import { readDefinitionScript } from './video-script.js';

const port = parentPort!;
// A pending top-level await remains owned by the caller until its deadline or cancellation.
port.ref();
const { path, params, traceImports } = workerData as {
  path: string;
  traceImports: boolean;
  params?: VideoParameters;
};
try {
  const result = await readDefinitionScript(
    path,
    (input) => port.postMessage({ input }),
    params,
    traceImports ? (edge) => port.postMessage({ edge }) : undefined,
  );
  port.postMessage({ result });
} catch (error) {
  port.postMessage({
    error: error instanceof Error ? error.message : String(error),
    sourceChange: findSourceChange(error)?.change,
  });
}
