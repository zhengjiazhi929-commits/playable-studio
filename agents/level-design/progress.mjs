import { log, now } from '../../core/events.mjs';

export function recordSceneProgress(project, stage, label, details = {}) {
  project.sceneProgress = { stage, label, updatedAt: now(), ...details };
  log(project, 'scene-stage', label, details.taskKey, { ...details, stage });
}

// Stage updates are synchronous repository transactions so GET can observe them
// while the next model or editor request is still in flight.
export async function observeSceneWork(onProgress, work) {
  let stage, context;
  const report = (nextStage, label, details = {}) => {
    stage = nextStage;
    context = details;
    onProgress?.(stage, label, details);
  };
  try {
    return await work(report);
  } catch (error) {
    if (stage) {
      const reason = String(error.message || error).slice(0, 650);
      onProgress?.('failed', reason, { ...context, failedStage: stage });
    }
    throw error;
  }
}
