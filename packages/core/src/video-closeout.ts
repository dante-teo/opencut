export interface RebuildEvidence {
  input: string;
  inputSha256: string;
  upstreamKey?: string;
  recipe: unknown;
  toolVersions: Record<string, string>;
  externalDependencies: string[] | null;
}

type Step = {
  assetId: string;
  step: number;
  key?: string;
  format: string;
  status: 'reuse' | 'rebuild';
  rebuildEvidence?: RebuildEvidence;
};

export interface RebuildStage {
  assetId: string;
  step: number;
  format: string;
  parameters: unknown;
  ffmpeg: string;
  externalDependencies: string[] | null;
}

/** Compare declarations and freshly probed tools even after an upstream miss. */
export function verifyRebuildStages(
  expected: readonly RebuildStage[],
  observed: readonly RebuildStage[],
) {
  if (!expected.length || expected.length !== observed.length) return false;
  const id = ({ assetId, step }: RebuildStage) =>
    JSON.stringify([assetId, step]);
  const current = new Map(observed.map((stage) => [id(stage), stage]));
  if (current.size !== observed.length) return false;
  for (const stage of expected) {
    const actual = current.get(id(stage));
    if (
      !actual ||
      !stage.format ||
      actual.format !== stage.format ||
      !stage.parameters ||
      typeof stage.parameters !== 'object' ||
      JSON.stringify(actual.parameters) !== JSON.stringify(stage.parameters) ||
      !stage.ffmpeg?.trim() ||
      /^(unknown|unavailable|null|undefined|\[\]|\{\})$/i.test(
        stage.ffmpeg.trim(),
      ) ||
      actual.ffmpeg !== stage.ffmpeg ||
      stage.externalDependencies?.length !== 0 ||
      actual.externalDependencies?.length !== 0
    )
      return false;
    current.delete(id(stage));
  }
  return current.size === 0;
}

export interface CloseoutRequiredFile {
  path: string;
  identity: string | null;
}

/** Compare retained inputs without requiring any derived media to exist. */
export function verifyCloseoutInputs(
  expected: readonly CloseoutRequiredFile[],
  observed: readonly CloseoutRequiredFile[],
) {
  const current = new Map(
    observed.map(({ path, identity }) => [path, identity]),
  );
  const original = new Set(expected.map(({ path }) => path));
  const missing: string[] = [];
  const changed: string[] = [];
  for (const { path, identity } of expected) {
    const actual = current.get(path);
    if (!actual) missing.push(path);
    else if (!identity || actual !== identity) changed.push(path);
  }
  for (const path of current.keys())
    if (!original.has(path)) changed.push(path);
  missing.sort();
  changed.sort();
  return {
    verified: missing.length === 0 && changed.length === 0,
    missing,
    changed,
  };
}

export function closeoutProof(
  steps: readonly Step[],
  key: string,
  completed: readonly {
    path: string;
    inputs: readonly { path: string; sha256: string }[];
    steps: readonly Pick<Step, 'key' | 'assetId' | 'step' | 'format'>[];
  }[],
  stages?: readonly RebuildStage[],
) {
  const uses = steps.filter((step) => step.key === key);
  const chains = uses
    .map((use) => {
      const chain = steps
        .filter(
          (step) =>
            step.assetId === use.assetId &&
            (stages !== undefined || step.step <= use.step),
        )
        .sort((a, b) => a.step - b.step);
      const source = chain[0]?.rebuildEvidence;
      const receipts = completed
        .filter(
          (receipt) =>
            source &&
            receipt.inputs.some(
              (input) =>
                input.path === source.input &&
                input.sha256 === source.inputSha256,
            ) &&
            chain.every((step) =>
              receipt.steps.some(
                (stage) =>
                  stage.assetId === step.assetId &&
                  stage.step === step.step &&
                  stage.key === step.key &&
                  stage.format === step.format,
              ),
            ),
        )
        .map(({ path }) => path)
        .sort();
      const blockers = new Set<string>();
      if (!receipts.length) blockers.add('no-matching-completed-build');
      if (stages) {
        const declared = stages.filter(
          ({ assetId }) => assetId === use.assetId,
        );
        const observed = chain.map(
          ({ assetId, step, format, rebuildEvidence }) => {
            const recipe = rebuildEvidence?.recipe;
            return {
              assetId,
              step,
              format,
              parameters:
                recipe && typeof recipe === 'object' && 'parameters' in recipe
                  ? recipe.parameters
                  : undefined,
              ffmpeg: rebuildEvidence?.toolVersions.ffmpeg ?? '',
              externalDependencies:
                rebuildEvidence?.externalDependencies ?? null,
            };
          },
        );
        if (!verifyRebuildStages(declared, observed))
          blockers.add('incomplete-or-unverified-rebuild-chain');
      }
      for (const [index, step] of chain.entries()) {
        const evidence = step.rebuildEvidence;
        if (
          step.status !== 'reuse' ||
          !step.key ||
          !/^[a-f0-9]{64}$/.test(step.key)
        )
          blockers.add('cache-entry-not-verified');
        if (!evidence) {
          blockers.add('missing-rebuild-evidence');
          continue;
        }
        if (!evidence.input || !/^[a-f0-9]{64}$/.test(evidence.inputSha256))
          blockers.add('missing-input-fingerprint');
        if (
          evidence.upstreamKey !== chain[index - 1]?.key ||
          (index > 0 && chain[index - 1]!.step >= step.step)
        )
          blockers.add('unverified-upstream-step');
        if (
          !evidence.recipe ||
          typeof evidence.recipe !== 'object' ||
          !('parameters' in evidence.recipe) ||
          !evidence.recipe.parameters ||
          !('format' in evidence.recipe) ||
          evidence.recipe.format !== step.format
        )
          blockers.add('missing-or-inconsistent-recipe');
        if (evidence.externalDependencies?.length !== 0)
          blockers.add('external-dependencies-not-verified');
        if (
          !evidence.toolVersions.ffmpeg ||
          Object.values(evidence.toolVersions).some(
            (value) =>
              !value.trim() ||
              /^(?:unknown|unavailable|null|undefined|\[\]|\{\})$/i.test(
                value.trim(),
              ),
          )
        )
          blockers.add('tool-version-not-verified');
      }
      return {
        assetId: use.assetId,
        step: use.step,
        chain,
        receipts,
        blockers: [...blockers].sort(),
        verified: blockers.size === 0,
      };
    })
    .sort((a, b) => a.assetId.localeCompare(b.assetId) || a.step - b.step);
  return {
    key,
    chains,
    verified: chains.length > 0 && chains.every((chain) => chain.verified),
  };
}
