import { compactThreshold, type PermissionMode, type ToolsMode } from '@akari/core';

/**
 * 実行の様子を人へ伝える文言。ヘッドレス（akari run）と対話画面（docs/spec/17-interactive.md）で共有する。
 * 同じ状態を、使い口によって違う言葉で言わないため。
 */

export function describeToolsMode(m: ToolsMode): string {
  if (m === 'native') return '関数呼び出し';
  if (m === 'prompted') return '本文ブロック（代替方式）';
  return '両対応';
}

/**
 * どの閾値で圧縮するかを、どの設定から来ているかと一緒に出す。
 * 文脈長が分かると compactAtTokens は使われない。見えないと、試すときに迷う（実際に迷った）。
 */
export function describeContext(
  settings: { mode: string; compactAtRatio: number; compactAtTokens: number },
  windowTokens: number | null,
): string {
  if (settings.mode === 'off') return '文脈: 圧縮しない（context.mode が off）';
  if (windowTokens === null) {
    return `文脈: 長さ不明 / 約${settings.compactAtTokens.toLocaleString()}トークンを超えたら圧縮（context.compactAtTokens）`;
  }
  const hi = compactThreshold(settings, windowTokens, false);
  const lo = compactThreshold(settings, windowTokens, true);
  const range =
    hi === lo ? `約${hi.toLocaleString()}` : `約${lo.toLocaleString()}〜${hi.toLocaleString()}`;
  return `文脈: 長さ ${windowTokens.toLocaleString()} / ${range}トークンを超えたら圧縮（context.compactAtRatio ${settings.compactAtRatio}。サーバがトークン数を報告しなければ低いほう）`;
}

export function describeMode(m: PermissionMode): string {
  return m === 'ask' ? '承認する' : m === 'autoEdit' ? '編集は自動・コマンドは承認' : 'すべて自動';
}

export function describeEnd(reason: string): string {
  const map: Record<string, string> = {
    done: '完了',
    aborted: '中断',
    'max-steps': 'ステップ上限で停止',
    error: 'エラーで停止',
    denied: '拒否により停止',
    loop: '同じ操作の繰り返しを検出して停止',
    'context-full': '文脈に入りきらないため停止',
    truncated: '応答が長さの上限で切れたまま停止',
  };
  return map[reason] ?? reason;
}

// 引数の短い要約と、代替方式のブロックを隠す仕組みは、デスクトップと共有するため core にある
export { summarizeArgs, createBlockFilter } from '@akari/core';
