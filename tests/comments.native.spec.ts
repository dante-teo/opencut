import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sources } from '../scripts/comments.ts';

test('discovers tracked and new owned files while respecting local ignores', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'comment-files-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'tracked.ts'), '');
  execFileSync('git', ['add', 'tracked.ts'], { cwd });
  writeFileSync(join(cwd, '.gitignore'), 'tracked.ts\nlocal/\n');
  writeFileSync(join(cwd, 'new.ts'), '// real');
  for (const dir of ['local', '.venv', 'vendor']) {
    mkdirSync(join(cwd, dir));
    writeFileSync(join(cwd, dir, 'dep.py'), '# dependency');
  }
  assert.deepEqual([...sources(cwd)].sort(), [
    '.gitignore',
    'new.ts',
    'tracked.ts',
  ]);
});

test('Python encoding declarations must occupy an eligible line', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'comment-python-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const files = [
    '#!/usr/bin/python3\n# coding: utf-8',
    'x=1 # coding: utf-8',
    'x=1\n# coding: utf-8',
  ].map((s, i) => {
    const path = join(cwd, i + '.py');
    writeFileSync(path, s);
    return path;
  });
  const result = execFileSync(
    'python3',
    ['scripts/python-comments.py', ...files],
    { encoding: 'utf8' },
  );
  assert.deepEqual(result.trim().split('\n'), [
    files[1] + ':1:5: Remove comment or docstring',
    files[2] + ':2:1: Remove comment or docstring',
  ]);
});
