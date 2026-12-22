import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// 同梱する書体（Noto Sans JP、SIL Open Font License 1.1）は、使用許諾の文を一緒に配る決まり
const fontLicense = {
  name: 'akari-font-license',
  generateBundle() {
    const file = require.resolve('@fontsource-variable/noto-sans-jp/LICENSE');
    this.emitFile({
      type: 'asset' as const,
      fileName: 'licenses/NotoSansJP-OFL.txt',
      source: fs.readFileSync(file, 'utf8'),
    });
  },
};

// 画面（renderer）だけを Vite で組む。メインと preload は tsc（tsconfig.json）。
// 読み込みは akari://app/ から行うので、相対パスで書き出す。
export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [react(), fontLicense],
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
