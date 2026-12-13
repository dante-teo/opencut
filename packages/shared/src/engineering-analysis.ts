export const engineeringCategories = [
  'noise',
  'clipping',
  'echo',
  'reverb',
  'pitch',
  'balance',
  'masking',
  'dynamics',
  'delivery',
] as const;
export type EngineeringCategory = (typeof engineeringCategories)[number];
export type EngineeringCoverage = {
  category: EngineeringCategory;
  state: 'measured' | 'partial' | 'unavailable' | 'inapplicable';
  reason?: string;
};
export type EngineeringMetric = {
  name: string;
  unit:
    | 'Hz'
    | 'cents'
    | 'ms'
    | 'samples'
    | 'dB'
    | 'dBFS'
    | 'dBTP'
    | 'LU'
    | 'LUFS'
    | 'ratio'
    | 'count';
  method: string;
  methodVersion: string;
  uncertainty: string;
} & ({ value: number } | { value: null; reason: string });
export type EngineeringInterval = { startSample: number; endSample: number };
export type EngineeringFinding = EngineeringInterval & {
  id: string;
  category: EngineeringCategory;
  entities: { kind: string; id: string }[];
  sourceRanges: (EngineeringInterval & { sourceId: string })[];
  metrics: EngineeringMetric[];
  confidence: number;
  limitations: string[];
  suggestion: string;
} & (
    { evidence: 'measured' } | { evidence: 'inferred'; evidenceIds: string[] }
  );
export type QualityAsset = { path: string; sha256: string };
export type QualityCandidate = {
  id: string;
  definition: string;
  revisionId: string;
  pcm: QualityAsset;
  delivery?: QualityAsset | undefined;
  renderReport: QualityAsset;
};
export type QualityConstraint = {
  metric: string;
  operator: 'lte' | 'gte' | 'eq';
  value: number;
  unit: string;
};
export type QualityRequest = {
  baseline: QualityCandidate;
  candidate: QualityCandidate;
  findingIds?: string[] | undefined;
  truth?: QualityAsset | undefined;
  constraints?: QualityConstraint[] | undefined;
};
export type QualityMetric = {
  name: string;
  unit: string;
  domain: 'pcm' | 'decoded' | 'matched';
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  direction: 'higher' | 'lower' | 'target';
  target?: number;
  uncertainty: string;
  confidence: number;
  state: 'measured' | 'unknown';
  reason?: string;
  methodVersion: string;
};
export type QualityEvaluation = {
  evaluationId: string;
  baselineId: string;
  candidateId: string;
  valid: boolean;
  improvement: 'supported' | 'unsupported' | 'unknown';
  metrics: QualityMetric[];
  conflicts: string[];
  failures: {
    code:
      | 'STALE_INPUT'
      | 'PARTIAL_OUTPUT'
      | 'CORRUPT_OUTPUT'
      | 'MISALIGNED'
      | 'LAYOUT_MISMATCH'
      | 'SYNC_ERROR'
      | 'CONSTRAINT_FAILED';
    message: string;
  }[];
  limitations: string[];
};
export type EngineeringAnalysis = {
  analysisId: string | null;
  cacheKey: string;
  coverage: EngineeringCoverage[];
  findings: EngineeringFinding[];
};
