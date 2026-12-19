export class UsageError extends Error {}

export class InlineEditSyntaxError extends SyntaxError {
  readonly issues = [{ code: 'invalid_json', path: [], message: this.message }];
}

export class EditError extends UsageError {
  constructor(
    message: string,
    readonly issues: readonly unknown[],
  ) {
    super(message);
  }
}

export function failUsage(message: string, options?: ErrorOptions): never {
  throw new UsageError(message, options);
}

export const isFrameIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function unsignedInteger(input: string | undefined) {
  if (input === undefined || !/^\d+$/.test(input)) return undefined;
  const value = Number(input);
  return isFrameIndex(value) ? value : undefined;
}

export function parseFrameIndex(
  flag: string,
  input: string | undefined,
  message = `--${flag} requires nonnegative safe integers.`,
) {
  const value = unsignedInteger(input);
  if (value === undefined) throw new UsageError(message);
  return value;
}

export function positiveIntegerOption<K extends string>(
  values: Partial<Record<K, string | undefined>>,
  key: K,
) {
  const value = values[key];
  if (value === undefined) return undefined;
  const n = unsignedInteger(value);
  if (!n) throw new UsageError(`--${key} must be a positive integer.`);
  return n;
}

export function stringOptions<K extends string>(names: readonly K[]) {
  return Object.fromEntries(
    names.map((name) => [name, { type: 'string' }]),
  ) as Record<K, { type: 'string' }>;
}
