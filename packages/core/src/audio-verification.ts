export interface FactoryCandidate {
  tree: string;
  candidateSha256: string;
}

// The authorized host supplies this pair from its immutable source export.
// A tree object ID alone cannot reproduce the digest of the recursive listing.
export function factoryCandidate(value: unknown): FactoryCandidate | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const { tree, candidateSha256 } = value as Partial<FactoryCandidate>;
  if (
    typeof tree !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree) ||
    typeof candidateSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(candidateSha256)
  )
    return undefined;
  return { tree, candidateSha256 };
}

export function verificationOutcome(
  candidate: FactoryCandidate | undefined,
  status: string,
  valid: boolean,
  measured: boolean,
  checks: readonly { state: string }[],
) {
  const verified =
    !!candidate &&
    status === 'complete' &&
    valid &&
    measured &&
    checks.length > 0 &&
    checks.every((check) => check.state === 'pass');
  return {
    candidateSha256: candidate?.candidateSha256 ?? null,
    tree: candidate?.tree ?? null,
    status: verified
      ? ('complete' as const)
      : status === 'error'
        ? ('error' as const)
        : ('incomplete' as const),
    verified,
    releaseApproved: false as const,
  };
}

export function compareStereoWindows(
  previewPcm: Float32Array,
  exportPcm: Float32Array,
  previewDecoded: Float32Array,
  exportDecoded: Float32Array,
  check: () => void,
) {
  check();
  const length = previewPcm.length;
  if (
    !length ||
    length % 2 !== 0 ||
    exportPcm.length !== length ||
    previewDecoded.length !== length ||
    exportDecoded.length !== length
  ) {
    throw new RangeError(
      'MISALIGNED: All four stereo windows must cover the same nonempty range.',
    );
  }
  const pcm = stereoDifference(previewPcm, exportPcm, check);
  const decoded = {
    preview: stereoDifference(previewPcm, previewDecoded, check),
    export: stereoDifference(exportPcm, exportDecoded, check),
    codecDelta: stereoDifference(previewDecoded, exportDecoded, check),
  };
  return { pcm, decoded };
}

export function stereoDifference(
  left: Float32Array,
  right: Float32Array,
  check: () => void,
) {
  if (!left.length || left.length !== right.length || left.length % 2 !== 0) {
    throw new RangeError(
      'MISALIGNED: Expected equal, nonempty stereo windows.',
    );
  }
  let maxAbsError = 0;
  let squared = 0;
  for (let index = 0; index < left.length; index++) {
    if ((index & 16383) === 0) check();
    const error = Math.abs(left[index]! - right[index]!);
    if (!Number.isFinite(error))
      throw new RangeError('CORRUPT_OUTPUT: Non-finite audio sample.');
    maxAbsError = Math.max(maxAbsError, error);
    squared += error * error;
  }
  check();
  return {
    channelCount: 2 as const,
    comparedSamples: left.length / 2,
    maxAbsError,
    // Exact equality has no finite logarithmic level. Keep the linear error available.
    rmsErrorDbfs: squared === 0 ? null : 10 * Math.log10(squared / left.length),
  };
}
