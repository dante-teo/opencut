import {
  pinnedSeparators,
  separationCatalog,
  separatorStore,
} from '@opencut/media';
import { resolve } from 'node:path';
import { withCommandCancellation } from './cancellation.js';
import type { CommandOptions } from './commands.js';
import { UsageError } from './usage.js';

export async function runSeparatorCommand(
  command: string,
  id: string,
  values: CommandOptions,
) {
  await withCommandCancellation(async (signal) => {
    if (command === 'models list') {
      const models = [];
      for (const model of separationCatalog) {
        signal.throwIfAborted();
        let status = 'unpinned';
        if (pinnedSeparators.some((pin) => pin.id === model.id)) {
          try {
            status = (await separatorStore(model.id).inspect(signal)).status;
          } catch (error) {
            signal.throwIfAborted();
            if (!(
              error instanceof Error && error.message.startsWith('UNAVAILABLE:')
            ))
              throw error;
            status = 'unavailable';
          }
        }
        models.push({ model, status });
      }
      console.log(
        values.json
          ? JSON.stringify(models)
          : models
              .map(({ model, status }) =>
                [
                  model.id,
                  status,
                  model.commercial,
                  model.license,
                  model.roles.join(', '),
                ].join('  '),
              )
              .join('\n'),
      );
      return;
    }
    const store = separatorStore(id);
    if (command === 'models install' && !values.checkpoint?.trim())
      throw new UsageError('Supply a local --checkpoint file.');
    if (command === 'models remove') {
      signal.throwIfAborted();
      await store.remove();
    }
    const result =
      command === 'models install'
        ? await store.install(resolve(values.checkpoint!), {
            signal,
            allowNonCommercial: values['allow-non-commercial'] === true,
          })
        : await store.inspect(signal);
    console.log(
      values.json ? JSON.stringify(result) : id + ' ' + result.status,
    );
  });
}
