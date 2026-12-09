import manifest from '../package.json' with { type: 'json' };

/** Shared application identity. */
export interface ApplicationInfo {
  readonly name: string;
  readonly version: string;
}

export function getApplicationInfo(): ApplicationInfo {
  return { name: 'OpenCut', version: manifest.version };
}
