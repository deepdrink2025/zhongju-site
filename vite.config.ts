import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import pdfjs from 'pdfjs-dist/package.json' with { type: 'json' };

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react(),
    viteStaticCopy({
      targets: ['cmaps', 'standard_fonts', 'wasm', 'iccs', 'LICENSE'].map((asset) => ({
        src: `node_modules/pdfjs-dist/${asset}`,
        dest: `assets/pdfjs/${pdfjs.version}`,
        rename: { stripBase: 2 },
      })),
    }),
  ],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      // 本地开发：把 API（名片 + 合同）代理到本地服务端
      '/api': 'http://127.0.0.1:8787',
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
});
