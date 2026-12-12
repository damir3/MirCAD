import { defineConfig } from 'vite';
import { mircadDev } from '../scripts/dev.mjs';

export default defineConfig({
	base: './',
	plugins: [mircadDev()],
	optimizeDeps: { exclude: ['@bokuweb/zstd-wasm'] },
	server: { host: '127.0.0.1', port: 5174, strictPort: true },
	worker: { format: 'es' },
});
