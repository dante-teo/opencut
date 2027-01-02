import { mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

export async function softwareEncoderEnv(directory: string) {
  const tools = join(directory, 'tools');
  await mkdir(tools);
  await writeFile(
    join(tools, 'ffmpeg'),
    `#!/bin/sh
for argument do
  if [ "$argument" = h264_videotoolbox ]; then exit 1; fi
done
export PATH="\${PATH#*:}"
exec ffmpeg "$@"
`,
    { mode: 0o755 },
  );
  return { ...process.env, PATH: tools + delimiter + process.env.PATH };
}
