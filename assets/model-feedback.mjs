// A hand-edited artifact is the new input. Earlier feedback remains in the
// audit trail, but must not be sent to the provider as another edit request.
export function currentModelFeedback(asset) {
  const history = asset.modelReviewHistory || [];
  const lastModelAdoption = history.findLastIndex(entry => entry.decision === 'adopt');
  const start = Math.max(asset.manualFeedbackBoundary ?? 0, lastModelAdoption + 1);
  return history.slice(start).filter(entry => entry.decision === 'revise');
}
