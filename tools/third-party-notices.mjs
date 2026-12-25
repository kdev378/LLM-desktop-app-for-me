#!/usr/bin/env node
/**
 * 同梱する部品のライセンス表示を1つのテキストにまとめる（docs/spec/09-security.md「ライセンス」）。
 *
 *   node tools/third-party-notices.mjs <node_modules のある場所> <出力ファイル>
 *
 * node_modules の中の部品を全部たどり、名前・版・ライセンス・本文（LICENSE / NOTICE）を書く。
 * 許可リスト（MIT / Apache-2.0 / BSD / ISC など）の外のライセンスがあれば、書かずに止まる（終了コード 1）。
 * 自分たちの部品（@akari/*）は本体の LICENSE / NOTICE に入っているので、ここには入れない。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 許すライセンス（SPDX の識別子）。09-security.md の許可リストと、その同類。 */
const ALLOWED = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'BlueOak-1.0.0',
  'Unlicense',
  'CC0-1.0',
  'Python-2.0',
]);

/** 本文を探すファイル名。 */
const TEXT_FILES = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;

export function collectPackages(nodeModules) {
  const out = new Map();
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.name.startsWith('@')) {
        visit(p);
        continue;
      }
      const pkgFile = path.join(p, 'package.json');
      if (fs.existsSync(pkgFile)) {
        let pkg;
        try {
          pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        } catch {
          pkg = null;
        }
        if (pkg?.name && pkg.version) {
          const key = `${pkg.name}@${pkg.version}`;
          if (!out.has(key)) out.set(key, { name: pkg.name, version: pkg.version, dir: p, pkg });
        }
      }
      // 入れ子の node_modules（版の違う同じ部品）
      visit(path.join(p, 'node_modules'));
    }
  };
  visit(nodeModules);
  return [...out.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

function licenseOf(pkg) {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license && typeof pkg.license.type === 'string') return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type ?? l).join(' OR ');
  return 'UNKNOWN';
}

/** "(MIT OR Apache-2.0)" のような式で、どれか1つが許可リストにあれば許す。AND は全部が要る。 */
export function isAllowed(expr) {
  const clean = expr.replace(/[()]/g, ' ').trim();
  if (/\sAND\s/i.test(clean)) return clean.split(/\s+AND\s+/i).every((x) => isAllowed(x));
  return clean.split(/\s+OR\s+/i).some((x) => ALLOWED.has(x.trim()));
}

export function buildNotices(nodeModules) {
  const packages = collectPackages(nodeModules).filter((p) => !p.name.startsWith('@akari/'));
  const refused = [];
  const parts = [
    'THIRD-PARTY NOTICES',
    '',
    'Akari には、次の第三者の部品が入っています。各部品のライセンスと著作権表示を、そのまま載せます。',
    'Chromium と Electron の表示は、同梱の LICENSES.chromium.html と LICENSE.electron.txt にあります。',
    '書体 Noto Sans JP（SIL Open Font License 1.1）の全文は、本体の LICENSE の末尾にあります。',
    '',
  ];
  for (const p of packages) {
    const license = licenseOf(p.pkg);
    if (!isAllowed(license)) refused.push(`${p.name}@${p.version}: ${license}`);
    const texts = fs
      .readdirSync(p.dir)
      .filter((f) => TEXT_FILES.test(f))
      .sort()
      .map((f) => fs.readFileSync(path.join(p.dir, f), 'utf8').trim());
    parts.push('='.repeat(78));
    parts.push(`${p.name} ${p.version}`);
    parts.push(`License: ${license}`);
    if (typeof p.pkg.homepage === 'string') parts.push(`Homepage: ${p.pkg.homepage}`);
    parts.push('');
    parts.push(
      texts.length > 0
        ? texts.join('\n\n')
        : `（本文のファイルがありません。ライセンス: ${license}）`,
    );
    parts.push('');
  }
  return { text: parts.join('\n'), count: packages.length, refused };
}

if (
  import.meta.url === `file://${process.argv[1]}` ||
  process.argv[1]?.endsWith('third-party-notices.mjs')
) {
  const [nodeModules, outFile] = process.argv.slice(2);
  if (!nodeModules || !outFile) {
    console.error('使い方: node tools/third-party-notices.mjs <node_modules> <出力ファイル>');
    process.exit(2);
  }
  const { text, count, refused } = buildNotices(nodeModules);
  if (refused.length > 0) {
    console.error('許可リストの外のライセンスがあります（09-security.md「ライセンス」）:');
    for (const r of refused) console.error(`  ${r}`);
    process.exit(1);
  }
  fs.writeFileSync(outFile, text);
  console.log(`${count} 個の部品の表示を ${outFile} に書きました。`);
}
