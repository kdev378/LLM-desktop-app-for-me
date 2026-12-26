#!/usr/bin/env node
/**
 * 配布物（インストーラ）を作る（docs/spec/09-security.md「配布」「P9 で決めたこと」）。
 *
 *   pnpm dist                # この OS の分（先に pnpm build が要る。pnpm dist は自分で組み立てる）
 *   pnpm dist -- --dir       # インストーラにせず、展開したアプリのフォルダだけ作る（確かめる用）
 *
 * 1. pnpm deploy で、デスクトップと CLI が実際に使う部品だけを dist-app/stage に平らに集める
 * 2. 試験・ソース・ほかの OS 用の部品を取り除く
 * 3. バージョンとコミット、第三者の表示（THIRD-PARTY-NOTICES.txt）を書く
 * 4. electron-builder で包む（出力は dist-app/out）
 *
 * 署名はしない（v1 の方針）。macOS は ad-hoc 署名（証明書なしの署名。Apple Silicon で起動するのに要る）だけ行う。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildNotices } from './third-party-notices.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktop = path.join(repo, 'apps', 'desktop');
const out = path.join(repo, 'dist-app');
const stage = path.join(out, 'stage');
const args = process.argv.slice(2);
const dirOnly = args.includes('--dir');
const platform = process.platform;

const step = (msg) => console.log(`\n▶ ${msg}`);
const run = (cmd, cmdArgs, opts = {}) =>
  execFileSync(cmd, cmdArgs, { stdio: 'inherit', cwd: repo, shell: platform === 'win32', ...opts });

// ---- 0. 組み立て ----
step('組み立て（pnpm -r build）');
run('pnpm', ['-r', 'build']);

// ---- 1. 部品を集める ----
step('使う部品を dist-app/stage に集める');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
run('pnpm', [
  '--config.node-linker=hoisted',
  '--filter',
  '@akari/desktop',
  'deploy',
  '--prod',
  '--legacy',
  stage,
]);

// ---- 2. 要らないものを除く ----
step('試験・ソース・ほかの OS 用の部品を除く');
const rm = (p) => fs.rmSync(p, { recursive: true, force: true });
const ownPackages = [
  stage,
  ...['core', 'embed', 'server', 'cli'].map((n) => path.join(stage, 'node_modules', '@akari', n)),
];
for (const dir of ownPackages) {
  for (const name of [
    'src',
    'test',
    'tsconfig.json',
    'tsconfig.renderer.json',
    'vite.config.ts',
    'dist-app',
  ]) {
    rm(path.join(dir, name));
  }
}
rm(path.join(stage, 'node_modules', '@types'));
// WebAssembly 版は、Node から使う分だけ残す（OS ごとの部品が動かないとき、例えば Intel の Mac での予備。
// 14-memory.md「実行の部品」）。ブラウザ向けの版・対応表・ソースは除く（145MB → 約15MB）
const ortWeb = path.join(stage, 'node_modules', 'onnxruntime-web');
const keepWeb = new Set([
  'ort.node.min.mjs',
  'ort.node.min.js',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
]);
if (fs.existsSync(ortWeb)) {
  for (const f of fs.readdirSync(path.join(ortWeb, 'dist'))) {
    if (!keepWeb.has(f)) rm(path.join(ortWeb, 'dist', f));
  }
  rm(path.join(ortWeb, 'lib'));
  rm(path.join(ortWeb, 'docs'));
}
// OS ごとの部品は、作る OS の分だけ残す（macOS は両方の CPU 向けに作るため、ある分を全部残す）
const ortBin = path.join(stage, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6');
if (fs.existsSync(ortBin)) {
  for (const os of fs.readdirSync(ortBin)) {
    if (os !== platform) {
      rm(path.join(ortBin, os));
      continue;
    }
    if (platform === 'darwin') continue;
    for (const arch of fs.readdirSync(path.join(ortBin, os))) {
      if (arch !== process.arch) rm(path.join(ortBin, os, arch));
    }
  }
}
// 対応表（source map）は配らない
const dropMaps = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) dropMaps(p);
    else if (e.name.endsWith('.map')) fs.rmSync(p);
  }
};
dropMaps(path.join(stage, 'dist'));

// ---- 3. バージョン・表示 ----
step('バージョンと第三者の表示を書く');
const pkg = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'));
let commit = process.env.AKARI_COMMIT ?? '';
if (!commit) {
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  } catch {
    commit = 'unknown';
  }
}
const buildInfo =
  JSON.stringify({ version: pkg.version, commit: commit.slice(0, 12) }, null, 2) + '\n';
fs.writeFileSync(path.join(stage, 'dist', 'build-info.json'), buildInfo);
fs.writeFileSync(
  path.join(stage, 'node_modules', '@akari', 'cli', 'dist', 'build-info.json'),
  buildInfo,
);

const notices = buildNotices(path.join(stage, 'node_modules'));
if (notices.refused.length > 0) {
  console.error('許可リストの外のライセンスがあります（09-security.md「ライセンス」）:');
  for (const r of notices.refused) console.error(`  ${r}`);
  process.exit(1);
}
const resources = path.join(out, 'resources');
rm(resources);
fs.mkdirSync(resources, { recursive: true });
fs.writeFileSync(path.join(resources, 'THIRD-PARTY-NOTICES.txt'), notices.text);
fs.copyFileSync(path.join(repo, 'LICENSE'), path.join(resources, 'LICENSE.txt'));
fs.copyFileSync(path.join(repo, 'NOTICE'), path.join(resources, 'NOTICE.txt'));
console.log(`第三者の部品 ${notices.count} 個の表示を書きました。`);

// ---- 4. 包む ----
step(dirOnly ? '展開したアプリを作る' : 'インストーラを作る');
const require = createRequire(path.join(desktop, 'package.json'));
const electronVersion = require('electron/package.json').version;
const { build, Platform } = require('electron-builder');
const binDir = path.join(desktop, 'build', 'bin');

const config = {
  appId: 'io.github.kdev378.akari',
  productName: 'Akari',
  copyright: 'Copyright 2026 Akari contributors',
  electronVersion,
  directories: {
    app: stage,
    output: path.join(out, 'out'),
    buildResources: path.join(desktop, 'build'),
  },
  // アイコン（tools/icon.mjs で作る）。macOS の .icns と Windows の .ico は、ここから electron-builder が作る
  icon: path.join(desktop, 'build', 'icon.png'),
  // CLI と埋め込みの係をアプリの Node でそのまま動かすため、1つのファイルに詰めない
  asar: false,
  // 部品は集めた時点でそろっている。OS ごとの部品は N-API（Node の版に左右されない）なので組み直さない
  npmRebuild: false,
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  files: ['**/*'],
  extraResources: [
    { from: resources, to: '.', filter: ['*.txt'] },
    { from: binDir, to: 'bin', filter: platform === 'win32' ? ['akari.cmd'] : ['akari'] },
  ],
  artifactName: '${productName}-${version}-${os}-${arch}.${ext}',
  mac: {
    category: 'public.app-category.developer-tools',
    target: [{ target: 'dmg', arch: ['arm64', 'x64'] }],
    // 証明書なしの署名（ad-hoc）。署名がまったく無いと Apple Silicon で「壊れている」と出て開けない
    identity: '-',
    hardenedRuntime: false,
    gatekeeperAssess: false,
  },
  dmg: { writeUpdateInfo: false },
  win: { target: [{ target: 'nsis', arch: ['x64'] }] },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    differentialPackage: false,
  },
  linux: {
    target: [
      { target: 'AppImage', arch: ['x64'] },
      { target: 'deb', arch: ['x64'] },
    ],
    executableName: 'akari-desktop',
    // 大きさごとの絵を入れる（デスクトップ環境が合う大きさを選ぶ）
    icon: path.join(desktop, 'build', 'icons'),
    category: 'Development',
    maintainer: 'kdev378 <kdev378@users.noreply.github.com>',
    synopsis: 'ローカルLLM用のデスクトップアプリとCLI',
  },
  // Linux で、動いている窓と .desktop の項目を結びつける
  extraMetadata: { desktopName: 'akari-desktop.desktop' },
  publish: null,
};

const targets =
  platform === 'darwin'
    ? Platform.MAC.createTarget(dirOnly ? ['dir'] : undefined)
    : platform === 'win32'
      ? Platform.WINDOWS.createTarget(dirOnly ? ['dir'] : undefined)
      : Platform.LINUX.createTarget(dirOnly ? ['dir'] : undefined);

const files = await build({ targets, config, publish: 'never' });
step('できたもの');
for (const f of files) console.log(`  ${path.relative(repo, f)}`);

// 改ざんされていないかを確かめるための値（SHA-256）。署名しない代わりに、配布物と一緒に出す（README「インストール」）。
// 形は sha256sum -c でそのまま確かめられるもの。GitHub Actions では実行の画面（Summary）にも出す
if (!dirOnly) {
  const installers = files.filter((f) => /\.(exe|dmg|AppImage|deb)$/.test(f));
  const lines = installers.map((f) => {
    const hash = createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    return `${hash}  ${path.basename(f)}`;
  });
  const name = `SHA256SUMS-${platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : 'linux'}.txt`;
  const sums = path.join(out, 'out', name);
  fs.writeFileSync(sums, lines.join('\n') + '\n');
  step(`確かめるための値（${path.relative(repo, sums)}）`);
  for (const l of lines) console.log(`  ${l}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### SHA-256（${name}）\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n`,
    );
  }
}
