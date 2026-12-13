import type { auditDelivery } from '@opencut/core/video';

type AuditResult = Awaited<ReturnType<typeof auditDelivery>>;
type Finding = AuditResult['findings'][number];

const findingLimit = 16;

function visibleFindings(findings: readonly Finding[]) {
  const failures: Finding[] = [];
  const other: Finding[] = [];
  for (const finding of findings) {
    if (finding.status === 'pass') continue;
    if (finding.status === 'fail') {
      failures.push(finding);
      if (failures.length === findingLimit) break;
    } else if (other.length < findingLimit) {
      other.push(finding);
    }
  }
  return failures.concat(other.slice(0, findingLimit - failures.length));
}

export function auditLines(result: AuditResult) {
  const { media, coverage, summary, status } = result;
  return [
    'OpenCut delivery audit · ' + status,
    `${media.video?.width} × ${media.video?.height} · ${media.video?.frameRate} fps · ${media.durationSeconds.toFixed(3)}s · ${coverage.decodedFrames} frames`,
    `${coverage.verifiedCues}/${coverage.audioCues} cues verified · ${coverage.segmentBoundaries} seams · ${summary.warning} warnings · ${summary.fail} failures · ${summary.inconclusive} inconclusive · ${summary.skipped} skipped`,
    ...visibleFindings(result.findings).map(
      (f) => `${f.timestamp.toFixed(3)}s · ${f.id} · ${f.reason}`,
    ),
  ];
}
