import type { WebSettings } from '../config/schema.js';
import { createSearchProvider, type SearchError } from './search.js';

/**
 * Web を有効にするときの同意の文と、届くかの確認。仕様: docs/spec/15-web.md
 * CLI（akari web enable / doctor）と設定画面で同じ文・同じ確かめ方にするため、ここに置く。
 */

/** 有効にする前に見せる文（1行ずつ）。何がどこへ送られるか、何を聞くか。 */
export function describeWebEnable(w: WebSettings): string[] {
  const dest =
    w.search.provider === 'searxng'
      ? `SearXNG（${w.search.url}）。あなたが立てたサーバで、そこから先の検索エンジンへ送られます`
      : 'Tavily（https://api.tavily.com）。外部の会社のサービスです';
  return [
    'Web 検索とページ取得を、モデルの道具として渡します。',
    `- 検索語の送り先: ${dest}`,
    '- ページは、この PC からそのサイトへ直接取りに行きます（この PC・社内などの内部のアドレスは取りません）',
    `- 承認: 検索は${w.consent === 'perRun' ? '実行ごとに最初の1回、送る検索語を見せて聞きます' : '聞きません（検索語は毎回表示します）'}。` +
      'ページの取得は、権限が full でなければ URL を見せて聞きます',
    '- 取ってきた中身には、モデルを騙そうとする文章が混ざりうるため、ファイルの書き込みとコマンドの承認は外しません',
  ];
}

export type WebCheckRow = {
  item: string;
  /** true: 良い / false: 駄目 / null: 知らせるだけ */
  ok: boolean | null;
  detail: string;
  hint?: string;
};

/** 届くかの確認（akari web doctor と同じ）。検索を1回だけ実際に投げる。 */
export async function diagnoseWeb(w: WebSettings, root?: string): Promise<WebCheckRow[]> {
  const rows: WebCheckRow[] = [];
  rows.push({
    item: 'モデルへ渡すか',
    ok: w.enabled ? true : null,
    detail: w.enabled
      ? `有効（検索の承認: ${w.consent === 'perRun' ? '実行ごとに最初の1回' : '聞かない'}）`
      : '無効（akari web enable で有効にする）',
  });
  try {
    const p = await createSearchProvider(w, root);
    try {
      const r = await p.search('Akari web doctor', 1);
      rows.push({
        item: '検索',
        ok: true,
        detail: `${p.label} から ${r.length} 件の結果が返りました`,
      });
    } catch (err) {
      const e = err as SearchError;
      rows.push({
        item: '検索',
        ok: false,
        detail: `${p.label}: ${e.message}`,
        ...(e.hint ? { hint: e.hint } : {}),
      });
    }
  } catch (err) {
    const e = err as SearchError;
    rows.push({ item: '検索', ok: false, detail: e.message, ...(e.hint ? { hint: e.hint } : {}) });
  }
  rows.push({
    item: '取得',
    ok: null,
    detail:
      `この PC から直接取りに行きます（プロキシは使いません）。上限 ${Math.round(w.fetch.maxBytes / 1024)}KB・` +
      `${w.fetch.timeoutMs / 1000}秒・リダイレクト ${w.fetch.maxRedirects} 回。` +
      (w.fetch.privateHosts.length
        ? `内部でも許すホスト: ${w.fetch.privateHosts.join(', ')}`
        : '内部のアドレスは取りません'),
  });
  return rows;
}
