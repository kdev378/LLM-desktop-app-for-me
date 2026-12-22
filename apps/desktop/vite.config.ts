import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 画面（renderer）だけを Vite で組む。メインと preload は tsc（tsconfig.json）。
// 読み込みは akari://app/ から行うので、相対パスで書き出す。
export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [react()],
  build: {
    outDir: '../../dist/renderer',
    emptyOutDir: true,
    // 外部への読み込みを作らない。CSP は script-src 'self'
    modulePreload: { polyfill: false },
    sourcemap: true,
    // 手元のファイルから読むので、大きさの警告は出さない（ネットワーク越しに配らない）
    chunkSizeWarningLimit: 2000,
  },
});
