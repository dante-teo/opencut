const activeSourceDb = -40;
const nearSilentDialogueDb = -70;

export function dialogueLevels(source: number, dialogue: number) {
  const difference = dialogue - source;
  const diagnostics = {
    sourceMeanVolumeDb: Number.isFinite(source) ? source : null,
    dialogueMeanVolumeDb: Number.isFinite(dialogue) ? dialogue : null,
    levelDifferenceDb: Number.isFinite(difference)
      ? Number(difference.toFixed(1))
      : null,
  };
  const warnings = [];
  if (
    Number.isFinite(source) &&
    source >= activeSourceDb &&
    dialogue <= nearSilentDialogueDb
  ) {
    warnings.push({
      code: 'DIALOGUE_NEAR_SILENT' as const,
      message:
        'Dialogue is nearly silent. Review the dialogue stem before timeline use. Music or environmental sound may contain little speech.',
    });
  }
  return { diagnostics, warnings };
}
