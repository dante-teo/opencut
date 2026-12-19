import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { ParserOptions } from 'prettier';
import { parsers as yaml } from 'prettier/plugins/yaml';
import { parsers as html } from 'prettier/plugins/html';
import tseslint from 'typescript-eslint';

const excluded = new Set([
  '.git',
  '.venv',
  'venv',
  'site-packages',
  'node_modules',
  '.pnpm-store',
  'dist',
  'target',
  'coverage',
  'playwright-report',
  'test-results',
  'conformance-results',
  'vendor',
  'third_party',
  'third-party',
  'pnpm-lock.yaml',
]);
const javascript = /^\.[cm]?[jt]sx?$/;
const native = /^\.(rs|swift|m|mm|h|hpp|c|cpp|cc|css|json|jsonc)$/;
const markup = /^\.(html|svg|xml)$/;
const hash = /^\.(sh|bash|zsh|rb|toml|ya?ml)$/;

export function* sources(directory = '.'): Generator<string> {
  const files = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: directory, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  for (const path of files.split('\0')) {
    if (
      !path ||
      path.startsWith('tests/fixtures/generated/') ||
      path.split('/').some((part) => excluded.has(part))
    )
      continue;
    if (lstatSync(join(directory, path), { throwIfNoEntry: false })?.isFile())
      yield path;
  }
}

function* yamlComments(source: string) {
  const tree: unknown = yaml.yaml.parse(source, {} as ParserOptions);
  const found = new Set<number>();
  function visit(node: unknown) {
    if (!node || typeof node !== 'object') return;
    if ('type' in node && node.type === 'comment') {
      found.add(
        (node as { type: string; position: { start: { offset: number } } })
          .position.start.offset,
      );
      return;
    }
    for (const child of Object.values(node)) visit(child);
  }
  visit(tree);
  yield* [...found].sort((a, b) => a - b);
}

function* hashComments(source: string, ext: string) {
  const ruby = ext === '.rb',
    shell = !ruby && ext !== '.toml';
  let quote = '';
  const substitutions: string[] = [];
  const pending: { word: string; indent: string }[] = [];
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (
      !quote &&
      ruby &&
      (!i || source[i - 1] === '\n') &&
      /^=begin(?:\s|$)/.test(source.slice(i))
    ) {
      yield i;
      const end = /^=end(?:[ \t].*)?\r?$/gm;
      end.lastIndex = i;
      if (!end.exec(source)) return;
      i = end.lastIndex - 1;
      continue;
    }
    if (c === '\\' && (shell || quote) && (!quote.startsWith("'") || ruby)) {
      i++;
      continue;
    }
    if (shell && quote !== "'" && source.startsWith('$(', i)) {
      substitutions.push(quote);
      quote = '';
      i++;
      continue;
    }
    if (quote) {
      if (source.startsWith(quote, i)) {
        i += quote.length - 1;
        quote = '';
      }
      continue;
    }
    if (shell && substitutions.length) {
      if (c === '(') substitutions.push('');
      if (c === ')') quote = substitutions.pop()!;
    }
    if (c === '\n' && pending.length) {
      for (const { word, indent } of pending.splice(0)) {
        while (i < source.length) {
          const next = source.indexOf('\n', i + 1);
          if (next < 0) return;
          const line = source.slice(i + 1, next).replace(/\r$/, '');
          i = next;
          if (
            (indent === '~'
              ? line.trimStart()
              : indent === '-'
                ? line.replace(/^\t+/, '')
                : line) === word
          )
            break;
        }
      }
      continue;
    }
    if ((shell || ruby) && source.startsWith('<<', i)) {
      if (source.startsWith('<<<', i)) {
        i += 2;
        continue;
      }
      const match = (
        ruby ? /^<<([-~]?)(['"]?)(\w+)\2/ : /^<<(-?)[ \t]*(['"]?)([\w.-]+)\2/
      ).exec(source.slice(i));
      if (match) {
        pending.push({ word: match[3]!, indent: match[1]! });
        i += match[0].length - 1;
      }
      continue;
    }
    if (c === "'" || c === '"' || (shell && c === '\x60')) {
      quote =
        ext === '.toml' && source.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      i += quote.length - 1;
    } else if (
      c === '#' &&
      (!shell || !i || /[\s;|&()]/.test(source[i - 1]!))
    ) {
      if (i || ext === '.toml' || !source.startsWith('#!')) yield i;
      i = source.indexOf('\n', i);
      if (i < 0) return;
      i--;
    }
  }
}

function* nativeComments(source: string, ext: string) {
  const nested = ext === '.rs' || ext === '.swift';

  const tokens =
    ext === '.swift'
      ? /\/\*|\/\/|#*(?:"{3}|")|[()]/g
      : ext === '.rs'
        ? /\/\*|\/\/|\b[bc]?r(#*)"|["']/g
        : ext === '.css'
          ? /\/\*|\burl\(\s*(?![\s"'])|["']/gi
          : /\/\*|\/\/|["']/g;
  const interpolation: string[] = [];
  let swiftString = '';
  while (tokens.lastIndex < source.length) {
    if (swiftString) {
      const hashes = swiftString.match(/^#*/)![0];
      const end = swiftString.slice(hashes.length) + hashes;
      while (tokens.lastIndex < source.length) {
        const i = tokens.lastIndex++;
        if (source.startsWith(end, i)) {
          tokens.lastIndex = i + end.length;
          swiftString = '';
          break;
        }
        if (source.startsWith('\\' + hashes, i)) {
          tokens.lastIndex += hashes.length;
          if (source[tokens.lastIndex++] === '(') {
            interpolation.push(swiftString);
            swiftString = '';
            break;
          }
        }
      }
      continue;
    }
    const match = tokens.exec(source);
    if (!match) return;
    const token = match[0],
      start = match.index;
    if (token === '(' || token === ')') {
      if (token === '(') interpolation.push('');
      else swiftString = interpolation.pop() ?? '';
      continue;
    }
    if (ext === '.swift' && token.endsWith('"')) {
      swiftString = token;
      continue;
    }
    if (ext === '.css' && /^url/i.test(token)) {
      while (tokens.lastIndex < source.length) {
        const c = source[tokens.lastIndex++];
        if (c === ')') break;
        if (c === '\\') tokens.lastIndex++;
      }
      continue;
    }
    if (token === '//') {
      if (ext === '.css') continue;
      yield start;
      const end = source.indexOf('\n', start);
      if (end < 0) return;
      tokens.lastIndex = end;
    } else if (token === '/*') {
      yield start;
      let depth = 1;
      while (depth && tokens.lastIndex < source.length) {
        const i = tokens.lastIndex++;
        if (source.startsWith('*/', i)) {
          depth--;
          tokens.lastIndex++;
        } else if (nested && source.startsWith('/*', i)) {
          depth++;
          tokens.lastIndex++;
        }
      }
    } else if (ext === '.rs' && match[1] !== undefined) {
      const end = '"' + match[1];
      const index = source.indexOf(end, tokens.lastIndex);
      if (index < 0) return;
      tokens.lastIndex = index + end.length;
    } else {
      if (
        token === "'" &&
        ext === '.rs' &&
        !/^'(?:\\.|[^'\\])'/u.test(source.slice(start))
      )
        continue;
      const quote = token;
      let i = tokens.lastIndex;
      while (i < source.length && !source.startsWith(quote, i))
        i += source[i] === '\\' ? 2 : 1;
      tokens.lastIndex = i + quote.length;
    }
  }
}

type MarkupNode = {
  kind: string;
  name?: string;
  attrs?: { name: string; value: string }[];
  children?: MarkupNode[];
  sourceSpan: { start: { offset: number }; end: { offset: number } };
};

function* markupComments(node: MarkupNode, source: string): Generator<number> {
  if (
    node.kind === 'comment' &&
    source.startsWith('<!--', node.sourceSpan.start.offset)
  )
    yield node.sourceSpan.start.offset;
  const tag = node.name?.toLowerCase();
  for (const child of node.children ?? []) {
    if ((tag === 'script' || tag === 'style') && child.kind === 'text') {
      const type = node.attrs
        ?.find((attr) => attr.name.toLowerCase() === 'type')
        ?.value.split(';')[0]
        ?.trim()
        .toLowerCase();
      const ext =
        tag === 'style'
          ? !type || type === 'text/css'
            ? 'css'
            : null
          : !type ||
              type === 'module' ||
              /^(?:text|application)\/(?:java|ecma)script$/.test(type)
            ? 'js'
            : /(?:[+/]json$|^importmap$|^speculationrules$)/.test(type)
              ? 'json'
              : null;
      if (!ext) continue;
      const { start, end } = child.sourceSpan;
      try {
        for (const offset of offsets(
          'inline.' + ext,
          source.slice(start.offset, end.offset),
        ))
          yield start.offset + offset;
      } catch (error) {
        throw new ScanError(start.offset + errorOffset(error), error);
      }
    } else yield* markupComments(child, source);
  }
}

class ScanError extends Error {
  offset: number;
  constructor(offset: number, cause: unknown) {
    super(String(cause));
    this.offset = offset;
  }
}
function errorOffset(error: unknown, source = '') {
  const e = error as {
    index?: number;
    offset?: number;
    loc?: { start?: { offset?: number; line?: number; column?: number } };
  };
  const start = e.loc?.start;
  if (start?.line && start.column && source) {
    return (
      source
        .split('\n', start.line - 1)
        .reduce((n, line) => n + line.length + 1, 0) +
      start.column -
      1
    );
  }
  return e.offset ?? e.index ?? start?.offset ?? 0;
}
const ignores = new Set(['.gitignore', '.prettierignore']);
function* scan(filePath: string, source: string): Generator<number> {
  const ext = filePath.endsWith('.rb.in') ? '.rb' : extname(filePath);

  if (ignores.has(basename(filePath))) {
    for (const m of source.matchAll(/^#/gm)) yield m.index;
  } else if (/^\.ya?ml$/.test(ext)) yield* yamlComments(source);
  else if (javascript.test(ext)) {
    if (!/\/[/*]/.test(source)) return;
    const parse = tseslint.parser.parseForESLint as (
      source: string,
      options: { filePath: string; comment: boolean; range: boolean },
    ) => {
      ast: {
        body: { range: [number, number] }[];
        comments: { range: [number, number] }[];
      };
    };
    const { ast } = parse(source, {
      filePath,
      comment: true,
      range: true,
    });
    for (const comment of ast.comments) {
      const [start, end] = comment.range;

      const text = source.slice(start, end);
      const leading = start < (ast.body[0]?.range[0] ?? source.length);
      const ownLine = !source
        .slice(source.lastIndexOf('\n', start - 1) + 1, start)
        .trim();
      if (
        leading &&
        ownLine &&
        /^\/\/\/\s*<reference\s+(?:lib|types|path)=["'][^"']+["'](?:\s+preserve=["']true["'])?\s*\/>\s*$/.test(
          text,
        )
      )
        continue;
      if (
        ownLine &&
        (/^\/\/\/?\s*@ts-(?:expect-error|ignore)\b/.test(text) ||
          (leading && /^\/\/\/?\s*@ts-(?:no)?check\b/.test(text)))
      )
        continue;
      yield start;
    }
  } else if (native.test(ext)) yield* nativeComments(source, ext);
  else if (hash.test(ext)) yield* hashComments(source, ext);
  else if (markup.test(ext))
    yield* markupComments(
      html.html.parse(source, {} as ParserOptions) as MarkupNode,
      source,
    );
}

export function* offsets(path: string, source: string) {
  for (const offset of scan(path, source)) {
    if (
      !source.slice(0, offset).trim() &&
      /^(?:\/\*+!?|\/\/|#|<!--)\s*(?:\*\s*)?(?:Copyright\b|SPDX-License-Identifier:|@license\b)/i.test(
        source.slice(offset),
      )
    )
      continue;
    yield offset;
  }
}
export function* diagnostics(path: string, source: string) {
  function message(offset: number, reason: string) {
    const prefix = source.slice(0, offset);
    return (
      path +
      ':' +
      prefix.split('\n').length +
      ':' +
      (offset - prefix.lastIndexOf('\n')) +
      ': ' +
      reason
    );
  }
  try {
    for (const offset of offsets(path, source))
      yield message(offset, 'Remove comment');
  } catch (error) {
    yield message(errorOffset(error, source), String(error));
  }
}

if (import.meta.main) {
  const python = [];
  for (const path of sources()) {
    if (path.endsWith('.py')) {
      python.push(path);
      continue;
    }
    const ext = extname(path);
    if (
      !javascript.test(ext) &&
      !native.test(ext) &&
      !markup.test(ext) &&
      !hash.test(ext) &&
      !ignores.has(basename(path)) &&
      !path.endsWith('.rb.in')
    )
      continue;
    const source = readFileSync(path, 'utf8');

    for (const message of diagnostics(path, source)) {
      console.error(message);
      process.exitCode = 1;
    }
  }
  if (python.length) {
    const output = pythonDiagnostics(python);
    if (output) {
      process.stderr.write(output);
      process.exitCode = 1;
    }
  }
}

export function pythonDiagnostics(paths: string[], env = process.env) {
  try {
    return execFileSync('python3', ['scripts/python-comments.py', ...paths], {
      encoding: 'utf8',
      env,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return 'Lint requires Python 3.10 or newer. Install python3 and add it to PATH.\n';
  }
}
