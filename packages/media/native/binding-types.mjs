import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import process from 'node:process';

const temporary = mkdtempSync(join(tmpdir(), 'opencut-binding-'));
const inventory = join(temporary, 'types.ndjson');
const output = 'dist/kernel-bindings.d.ts';
const staged = output + '.' + process.pid;
try {
  writeFileSync(inventory, '');
  execFileSync(
    'cargo',
    [
      'check',
      '--locked',
      '-p',
      'opencut-kernels',
      '--features',
      'napi-derive/type-def',
    ],
    {
      env: { ...process.env, TYPE_DEF_TMP_PATH: inventory },
      stdio: 'inherit',
    },
  );
  const records = readFileSync(inventory, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const declarations = records.flatMap(({ kind, name, def }) => {
    switch (kind) {
      case 'fn':
        return [def];
      case 'interface': {
        // N-API accepts an explicitly undefined Option field on these input objects.
        const fields = [
          'DecodeInput',
          'DecodeWindow',
          'Speed',
          'DeliveryOptions',
        ].includes(name)
          ? def.replace(/^(\w+\?: .+)$/gm, '$1 | undefined')
          : def;
        return [`export interface ${name} {\n${fields}\n}`];
      }
      case 'impl':
        return [`export declare class ${name} {\n${def}\n}`];
      case 'struct':
        return [];
      default:
        throw new Error('Unsupported N-API declaration: ' + kind);
    }
  });
  mkdirSync('dist', { recursive: true });
  writeFileSync(staged, declarations.sort().join('\n') + '\n');
  renameSync(staged, output);
} finally {
  rmSync(staged, { force: true });
  rmSync(temporary, { recursive: true, force: true });
}
