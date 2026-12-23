/**
 * エージェント実行を画面に出すときの小道具。CLI（端末）とデスクトップで共有する。
 */

/** 道具の引数の短い要約（コマンド・パス・パターン。それ以外は短い JSON）。 */
export function summarizeArgs(args: unknown): string {
  if (args === null || typeof args !== 'object') return '';
  const rec = args as Record<string, unknown>;
  if (typeof rec.command === 'string') return rec.command.slice(0, 120);
  if (typeof rec.path === 'string') return rec.path;
  if (typeof rec.pattern === 'string') return rec.pattern;
  // MCP の道具など、形の決まっていない引数は短い JSON で見せる
  const json = JSON.stringify(rec);
  if (json === '{}') return '';
  return json.length > 120 ? `${json.slice(0, 119)}…` : json;
}

/**
 * 代替方式のとき、本文に混ざる akari-tool ブロックを画面から隠す。
 * 呼び出しの内容は直後の tool-call 行に出るので、情報は失われない。
 * チャンクの途中でフェンスが割れても壊れないよう、末尾を持ち越す。
 */
export function createBlockFilter(): { feed: (chunk: string) => string; flush: () => string } {
  const OPEN = '```akari-tool';
  const CLOSE = '```';
  let buf = '';
  let hidden = false;

  const feed = (chunk: string): string => {
    buf += chunk;
    let out = '';
    for (;;) {
      if (!hidden) {
        const i = buf.indexOf(OPEN);
        if (i === -1) {
          // フェンスの先頭が末尾に掛かっているかもしれない分だけ残す
          const keep = Math.min(buf.length, OPEN.length - 1);
          out += buf.slice(0, buf.length - keep);
          buf = buf.slice(buf.length - keep);
          return out;
        }
        out += buf.slice(0, i);
        buf = buf.slice(i + OPEN.length);
        hidden = true;
      } else {
        const j = buf.indexOf(CLOSE);
        if (j === -1) {
          const keep = Math.min(buf.length, CLOSE.length - 1);
          buf = buf.slice(buf.length - keep);
          return out;
        }
        buf = buf.slice(j + CLOSE.length);
        hidden = false;
      }
    }
  };

  const flush = (): string => {
    const rest = hidden ? '' : buf;
    buf = '';
    return rest;
  };

  return { feed, flush };
}
