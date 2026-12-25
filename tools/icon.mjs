#!/usr/bin/env node
/**
 * アイコンの絵（apps/desktop/build/icon.svg）から PNG を作る。絵を直したときだけ実行する。
 *
 *   node tools/icon.mjs
 *
 * electron-builder は icon.png（1024×1024）から macOS の .icns と Windows の .ico を自分で作る。
 * 描画には Playwright の Chromium を使う（開発用。配布物には入らない）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(repo, 'apps', 'desktop', 'build');
const svg = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');
const require = createRequire(path.join(repo, 'apps', 'desktop', 'package.json'));
const { chromium } = require('playwright');

const browser = await chromium.launch();
try {
  for (const [name, size] of [
    ['icon.png', 1024],
    ['icons/512x512.png', 512],
    ['icons/256x256.png', 256],
    ['icons/128x128.png', 128],
    ['icons/64x64.png', 64],
    ['icons/32x32.png', 32],
  ]) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(
      `<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`,
    );
    const out = path.join(dir, name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await page.screenshot({ path: out, omitBackground: true });
    await page.close();
    console.log(`${path.relative(repo, out)} を書きました。`);
  }
} finally {
  await browser.close();
}
