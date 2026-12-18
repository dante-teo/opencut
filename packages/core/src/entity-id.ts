import { z } from 'zod';

export const entityIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
    'Use a nonempty stable ID containing letters, digits, underscores or hyphens.',
  );
