import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import {createHandler} from './server/index.mjs';

function localApi(server) {
  // Older checkouts keep their ignored .env at the repository root after pulling the new layout.
  const legacy = resolve(server.config.root, '../../.env');
  const needsLegacy = !existsSync(resolve(server.config.root, '.env')) && existsSync(legacy);
  const env = needsLegacy ? {...parseEnv(readFileSync(legacy, 'utf8')), ...process.env} : process.env;
  const handler = createHandler({env});
  server.middlewares.use((req,res,next) => req.url?.startsWith('/api/') ? handler(req,res) : next());
}
export default defineConfig({
  plugins: [react(), {name:'local-workspace-api', configureServer:localApi, configurePreviewServer:localApi}],
  server: {host:'127.0.0.1', port:4327, strictPort:true},
  preview: {host:'127.0.0.1', port:4327, strictPort:true}
});
