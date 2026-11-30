import { problem } from '../../../core/errors.mjs';

const localEndpoints = {
  cocos: 'http://127.0.0.1:4396/mcp',
  unity: 'http://127.0.0.1:4397/mcp',
};

export function selectProjectEngine(engine = 'cocos') {
  if (engine !== 'cocos' && engine !== 'unity') throw problem(400, '请选择 Cocos 或 Unity。');
  return engine;
}

// The original unnamed endpoint belongs to existing Cocos projects.
export function configuredEngineUrl(env, engine = 'cocos') {
  return engine === 'unity' ? env.STUDIO_UNITY_MCP_URL : env.STUDIO_COCOS_MCP_URL || env.STUDIO_ENGINE_MCP_URL;
}

export function engineEnvironment(env, project) {
  const target = selectProjectEngine(project.engine);
  const configured = configuredEngineUrl(env, target);
  const key = target === 'unity' ? env.STUDIO_UNITY_MCP_KEY : env.STUDIO_COCOS_MCP_KEY;
  return {
    ...env,
    STUDIO_EXPECTED_ENGINE: target,
    STUDIO_REQUIRE_BUNDLED_BRIDGE: !configured,
    STUDIO_ENGINE_MCP_URL: configured || localEndpoints[target],
    // A shared token belongs to explicitly configured endpoints. A default
    // localhost port must not receive credentials for another adapter.
    STUDIO_ENGINE_MCP_KEY: key || (configured ? env.STUDIO_ENGINE_MCP_KEY : undefined),
  };
}
