import { defineConfig } from 'vite';

// The API (extraction, assets, speech) runs separately: `npm run server` on :8787.
export default defineConfig({
  server: { host: true, proxy: { '/api': 'http://localhost:8787' } },
  build: { rollupOptions: { input: 'index.html' } },
});
