import { problem } from '../../../core/errors.mjs';

export function selectProjectEngine(engine = 'cocos') {
  if (engine !== 'cocos' && engine !== 'unity') throw problem(400, '请选择 Cocos 或 Unity。');
  return engine;
}

// A project keeps its editor choice across jobs, manual syncs and restarts.
// The original unnamed endpoint belongs to existing Cocos projects.
export function engineEnvironment(env, project) {
  const target = selectProjectEngine(project.engine);
  const prefix = target === 'unity' ? 'STUDIO_UNITY_MCP_' : 'STUDIO_COCOS_MCP_';
  return {
    ...env,
    STUDIO_EXPECTED_ENGINE: target,
    STUDIO_ENGINE_MCP_URL: env[prefix + 'URL'] || (target === 'cocos' ? env.STUDIO_ENGINE_MCP_URL : undefined),
    STUDIO_ENGINE_MCP_KEY: env[prefix + 'KEY'] || env.STUDIO_ENGINE_MCP_KEY,
  };
}
