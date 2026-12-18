import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
// @ts-expect-error plain ESM helper without types
import { crossTermBridge } from './dev-bridge/plugin.mjs';

const projectRoot = process.env.CROSSTERM_PROJECT ?? path.resolve(__dirname, '..');

export default defineConfig({
  plugins: [react(), crossTermBridge({ projectRoot })],
  clearScreen: false,
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 8000 },
});
