import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseSpec } from '../../agents/planning/parse-spec.mjs';

const file = process.env.STUDIO_EVAL_CASES || new URL('./sample.json', import.meta.url);
const cases = JSON.parse(await readFile(file, 'utf8'));
assert.ok(Array.isArray(cases) && cases.length, '评估文件至少要有一个用例。');

for (const { title, brief, expectedAssets } of cases) {
  test('规划评估 · ' + title, async () => {
    assert.ok(Array.isArray(expectedAssets) && expectedAssets.length, '请标注成品中的资产。');
    // Only the brief goes to the planner. Human annotations are used for comparison afterwards.
    const spec = await parseSpec(brief, 'local', {});
    const actual = spec.assets.map(({ name, instances, parts }) => ({ name, instances, parts }));
    const normalize = (assets) => assets
      .map(({ name, instances, parts }) => ({ name, instances, parts: [...parts].sort() }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    assert.deepEqual(normalize(actual), normalize(expectedAssets));
  });
}
