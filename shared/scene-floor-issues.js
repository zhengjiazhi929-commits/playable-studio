const floorIssues = new Set([
  'ROUTE_FLOOR_UNVERIFIED',
  'FLOOR_UNKNOWN',
  'FLOOR_INVALID',
  'FLOOR_MISMATCH',
  'ROUTE_LEVEL_LINK_REQUIRED',
  'OUT_OF_BOUNDS',
  'ROUTE_OUT_OF_BOUNDS',
]);

export function floorReview(project) {
  const report = project.sceneInspection;
  if (!report || !project.scene || !project.sceneRepair?.feedbackId) return null;
  const ticket = project.sceneFeedback?.find((row) => row.id === project.sceneRepair.feedbackId);
  return ticket?.source === 'scene-check' &&
    ticket.status !== 'applied' &&
    report.sceneVersion === project.scene.version &&
    ticket.version === project.scene.version &&
    (report.specRevision ?? 0) === (project.spec?.revision ?? 0) &&
    report.issues?.some((row) => floorIssues.has(row.code))
    ? ticket
    : null;
}
