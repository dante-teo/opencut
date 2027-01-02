import { cliEntry as entry, invokeCli } from './cli-entry.js';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getApplicationInfo } from '@opencut/core';

const runIn = (cwd: string, ...args: string[]) => invokeCli(args, { cwd });
const run = (...args: string[]) => runIn(tmpdir(), ...args);

describe('standalone built CLI', () => {
  let catalogJson: string | undefined;
  function helpCatalog() {
    catalogJson ??= run('--help', '--json').stdout;
    return JSON.parse(catalogJson);
  }
  it.each([[], ['--help'], ['-h'], ['--help', '--version']])(
    'prints help for %j',
    (...args) => {
      const result = run(...args);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('Usage: opencut');
      expect(result.stdout).toContain('render <target>');
      expect(result.stdout).toContain('project graph');
    },
  );

  it('has a working executable entry point', () => {
    const result =
      process.platform === 'win32'
        ? run('--version')
        : spawnSync(entry, ['--version'], { encoding: 'utf8', cwd: tmpdir() });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${getApplicationInfo().version}\n`);
  });

  it.each(['--version', '-v'])('prints the core version for %s', (arg) => {
    const result = run(arg);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${getApplicationInfo().version}\n`);
    expect(result.stderr).toBe('');
  });

  it('prints clean JSON for help and version', () => {
    expect(JSON.parse(run('--version', '--json').stdout)).toEqual(
      getApplicationInfo(),
    );
    expect(helpCatalog().help).toContain('Usage: opencut');
  });

  it('rejects the former conversion command', () => {
    const result = run(
      'migrate',
      'old.opencut.json',
      '--output',
      'new.sequence.ts',
      '--json',
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr).error.message).toBe(
      "Unknown command 'migrate'.",
    );
    expect(helpCatalog().commands).not.toContainEqual(
      expect.objectContaining({ name: 'migrate' }),
    );
  });

  it('lists the same supported commands in both help forms', () => {
    const catalog = helpCatalog();
    expect(JSON.parse(run('help', '--json').stdout)).toEqual(catalog);
    expect(run('render', '--help').stdout).toContain('--no-subtitles');
  });

  it('prints scoped help without loading the media runtime', () => {
    const preload = `data:text/javascript,${encodeURIComponent(`
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@opencut/media')
            throw new Error('Help loaded the media runtime');
          return nextResolve(specifier, context);
        },
      });
    `)}`;
    const result = spawnSync(
      process.execPath,
      ['--import', preload, entry, 'help', 'render', '--json'],
      { encoding: 'utf8', cwd: tmpdir() },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout).help).toContain(
      '--encoder <auto|software|videotoolbox>',
    );
  });

  it('resolves subcommand help with option values before and between command words', () => {
    const result = run(
      '--size',
      '320',
      'preview',
      '--frame=12',
      'frame',
      '-h',
      '--json',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(
      JSON.parse(result.stdout).commands.map(
        ({ name }: { name: string }) => name,
      ),
    ).toEqual(['preview frame']);
  });

  it('reports an unknown subcommand when help is requested', () => {
    const result = run('help', 'online', 'missing', '--json');
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr).error.message).toBe(
      "Unknown command 'online missing'.",
    );
  });

  it('preserves repeated boolean options', () => {
    const result = run('-v', '--version');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${getApplicationInfo().version}\n`);
    expect(result.stderr).toBe('');
  });

  it.each([['--unknown'], ['render'], ['--version=no'], ['--no-version']])(
    'rejects unsupported arguments %j',
    (...args) => {
      const result = run(...args);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('opencut:');
      expect(result.stderr).toContain('--help');
    },
  );

  it.each([
    ['skills', 'install', 'other'],
    ['probe'],
    ['probe', 'a.mp4', 'extra'],
    ['probe', 'a.mp4', '--output', 'out.png'],
    ['extract-frame', 'a.mp4'],
    ['extract-frame', 'a.mp4', '--timestamp', 'NaN', '--output', 'out.png'],
    ['extract-frame', 'a.mp4', '--timestamp=-1', '--output', 'out.png'],
    ['extract-frame', 'a.mp4', '--timestamp', '1', '--output', 'out.jpg'],
    ['--json'],
    ['--version', 'probe', 'a.mp4'],
    ['probe', 'a.mp4', '--width', '640'],
    [
      'extract-frame',
      'a.mp4',
      '--timestamp',
      '0',
      '--output',
      'out.png',
      '--music',
      'music.wav',
    ],
    ['--version', '--fps', '30'],
  ])('rejects invalid media arguments %j', (...args) => {
    const result = run(...args);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('--help');
  });

  it('reports missing media files with a runtime exit code, including in JSON mode', () => {
    const result = run('probe', '/opencut-nonexistent-input.mp4', '--json');
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Cannot read media file');
  });

  it('explains missing ffprobe without launching Electron', () => {
    const result = invokeCli(['probe', entry, '--json'], {
      env: { ...process.env, PATH: '' },
      cwd: tmpdir(),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain("'ffprobe' was not found on PATH");
  });
});

describe('bundled agent skill', () => {
  let project: string;
  let destination: string;

  beforeEach(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), 'opencut skill ')));
    destination = join(project, '.agents', 'skills', 'video-editor');
  });

  afterEach(() => rmSync(project, { recursive: true, force: true }));

  it('shows the embedded skill before creating any project files', () => {
    const help = runIn(project, 'skills', '--help');
    expect(help.stdout).toContain('opencut skills install [--json]');
    expect(help.stdout).toContain(
      'opencut skills show [--reference <path>] [--json]',
    );
    const shown = runIn(project, 'skills', 'show');
    expect(shown.status, shown.stderr).toBe(0);
    expect(shown.stdout).toContain('name: video-editor');
    const json = runIn(project, 'skills', 'show', '--json');
    expect(json.status, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      ok: true,
      name: 'video-editor',
      path: 'SKILL.md',
      content: shown.stdout,
    });
    expect(readdirSync(project)).toEqual([]);

    const install = runIn(project, 'skills', 'install');
    expect(install.status, install.stderr).toBe(0);
    expect(readFileSync(join(destination, 'SKILL.md'), 'utf8')).toBe(
      shown.stdout,
    );
  });

  it.each([
    ['projects', 'PRODUCT.md', 'A channel in one OpenCut project'],
    ['editing', 'PRODUCT.md', 'From rushes to a first cut'],
    ['audio', 'DESIGNS.md', 'Professional Dialogue Mix'],
    ['motion', 'DESIGNS.md', 'Direct a shot'],
    ['recipes', 'DESIGNS.md', 'Sample a movement'],
    ['graphics', 'DESIGNS.md', 'Graphics'],
    ['review', 'PRODUCT.md', 'Review the actual cut'],
    ['cli', 'PRODUCT.md', 'OpenCut CLI'],
    ['sdk', 'ARCHITECTURE.md', 'TypeScript SDK'],
    ['workflow', 'PRODUCT.md', 'OpenCut quick start'],
    ['video-definitions', 'DESIGNS.md', 'Video as code'],
    ['beauty', 'DESIGNS.md', 'Beauty and body reshaping'],
  ])('shows the bundled %s guide as JSON', (reference, filename, title) => {
    const path = fileURLToPath(
      new URL(`../../docs/${filename}`, import.meta.url),
    );
    const result = runIn(
      project,
      'skills',
      'show',
      '--reference',
      `references/${reference}.md`,
      '--json',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      name: 'video-editor',
      path: realpathSync(path),
      content: expect.stringContaining(`# ${title}\n`),
    });
    const { content } = JSON.parse(result.stdout);
    expect(content.startsWith(`# ${title}\n`)).toBe(true);
    expect(content).not.toMatch(/^## /m);
    expect(readFileSync(path, 'utf8')).toContain(`#${content.trimEnd()}`);
    expect(readdirSync(project)).toEqual([]);
  });

  it('rejects paths outside the set of bundled references', () => {
    const result = runIn(
      project,
      'skills',
      'show',
      '--reference',
      'references/../../../docs/PRODUCT.md',
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('is not a bundled skill reference');
    expect(readdirSync(project)).toEqual([]);
  });

  it('installs the bundled skill and recognizes repeat installs', () => {
    const result = runIn(project, 'skills', 'install', '--json');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      path: destination,
      status: 'installed',
    });
    expect(readdirSync(destination)).toEqual(['SKILL.md']);
    const skill = readFileSync(join(destination, 'SKILL.md'), 'utf8');
    expect(skill).toMatch(
      /^---\nname: video-editor\ndescription: [^\n]+\n---\n/,
    );
    expect(skill).toContain('`opencut --help`');
    expect(skill).toContain(
      '](https://github.com/dante-teo/opencut/blob/main/docs/DESIGNS.md#video-as-code)',
    );
    expect(runIn(project, '--help').status).toBe(0);
    const repeat = runIn(project, 'skills', 'install', '--json');
    expect(repeat.status, repeat.stderr).toBe(0);
    expect(JSON.parse(repeat.stdout).status).toBe('already-installed');
    expect(readdirSync(join(project, '.agents', 'skills'))).toEqual([
      'video-editor',
    ]);
  });

  it('preserves a project skill with local edits', () => {
    const result = runIn(project, 'skills', 'install');
    expect(result.status, result.stderr).toBe(0);
    const reference = join(destination, 'SKILL.md');
    writeFileSync(reference, '# Project-specific instructions\n');
    const conflict = runIn(project, 'skills', 'install', '--json');
    expect(conflict.status).toBe(1);
    expect(JSON.parse(conflict.stderr).error.message).toContain(
      'A different skill already exists',
    );
    expect(readFileSync(reference, 'utf8')).toBe(
      '# Project-specific instructions\n',
    );
  });

  it('refuses a symlink for the project skills directory', () => {
    mkdirSync(join(project, '.agents'));
    const linked = join(project, 'linked');
    mkdirSync(linked);
    symlinkSync(linked, join(project, '.agents', 'skills'), 'dir');
    const result = runIn(project, 'skills', 'install');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('must be a directory inside the project');
    expect(readdirSync(linked)).toEqual([]);
  });
});
