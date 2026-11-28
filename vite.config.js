import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import {handler} from './server/index.mjs';

function localApi(server) {
  server.middlewares.use((req,res,next) => req.url?.startsWith('/api/') ? handler(req,res) : next());
}
export default defineConfig({
  plugins: [react(), {name:'local-workspace-api', configureServer:localApi, configurePreviewServer:localApi}],
  server: {host:'127.0.0.1', port:4327, strictPort:true},
  preview: {host:'127.0.0.1', port:4327, strictPort:true}
});
