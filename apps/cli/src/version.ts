import fs from 'node:fs';

/**
 * バージョンとコミット。配布物を作るとき（tools/dist.mjs）に、隣の build-info.json へ書き込まれる。
 * ソースから組み立てたときは build-info.json が無く、AKARI_COMMIT か「dev」になる（09-security.md「配布」）。
 */
function readBuildInfo(): { version?: string; commit?: string } {
  try {
    return JSON.parse(fs.readFileSync(new URL('./build-info.json', import.meta.url), 'utf8')) as {
      version?: string;
      commit?: string;
    };
  } catch {
    return {};
  }
}

const info = readBuildInfo();
export const VERSION = info.version ?? '0.1.0';
export const COMMIT = info.commit ?? process.env.AKARI_COMMIT ?? 'dev';
