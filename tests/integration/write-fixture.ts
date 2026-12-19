import { writeFile } from 'node:fs/promises';

export function writeJson(path: string, value: unknown) {
  return writeFile(path, JSON.stringify(value));
}

export function writeVideo(path: string, definition: unknown, suffix = '') {
  return writeFile(
    path,
    'export default ' + JSON.stringify(definition) + suffix,
  );
}
