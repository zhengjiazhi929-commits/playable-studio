import { importAsset } from '../../../assets/catalog.mjs';
import { problem } from '../../../core/errors.mjs';
import { body, json } from '../http.mjs';

export async function libraryRoute(req, res, url, { repo, harness }) {
  if (req.method === 'GET')
    return json(
      res,
      await harness.search.find(url.searchParams.get('q') || '', {
        connected: url.searchParams.get('mode') === 'connected',
        limit: 40,
      }),
    );
  if (req.method === 'POST') return json(res, importAsset(repo, await body(req)), 201);
  throw problem(404, '未找到该接口。');
}
