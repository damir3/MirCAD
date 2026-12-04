import { defineConfig } from 'vite';
import { mircadDev } from '../scripts/dev.mjs';

export default defineConfig({
	base: './',
	plugins: [mircadDev()],
	server: { host: '127.0.0.1', port: 5174, strictPort: true },
	worker: { format: 'es' },
});
