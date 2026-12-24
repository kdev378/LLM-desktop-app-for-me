import type {
  WorkAttachmentView,
  WorkChoice,
  WorkDecision,
  WorkEvent,
  WorkPermission,
  WorkPreview,
} from '../shared/api';

/**
 * 作業の出来事を、画面に並べる行へまとめる。実行中に届いたものも、保存から作り直したものも同じ道を通る。
 * 細切れの本文は1つに、同じ呼び出しの出力・承認・結果は1行にまとめる。
 */

export type ToolItem = {
  kind: 'tool';
  key: string;
  callId: string;
  name: string;
  summary: string;
  risk: 'read' | 'write' | 'execute';
  preview?: WorkPreview;
  output: string;
  result?: { ok: boolean; summary: string };
  approval?: {
    prompt: string;
    choices: WorkChoice[];
    preview?: WorkPreview;
    /** 答えた後なら、その答え。 */
    resolved?: WorkDecision;
  };
};

export type RunStartItem = {
  kind: 'run-start';
  key: string;
  runId: string;
  workspace: string;
  model: string;
  permission: WorkPermission | null;
  sandbox: string | null;
  instructionFiles: string[];
};

export type RunEndItem = {
  kind: 'run-end';
  key: string;
  runId: string;
  reason: string;
  changedFiles: string[];
  error: string | null;
};

export type TimelineItem =
  | { kind: 'user'; key: string; text: string; attachments: WorkAttachmentView[] }
  /** runId はその応答を出した実行（「このファイルへ適用」の書き込みを、その実行の変更記録へ入れる）。 */
  | { kind: 'text'; key: string; text: string; runId: string | null }
  | { kind: 'reasoning'; key: string; text: string }
  | { kind: 'notice'; key: string; level: 'info' | 'warn'; message: string }
  | ToolItem
  | RunStartItem
  | RunEndItem;

export type Timeline = {
  items: TimelineItem[];
  /** 終わっていない実行（あれば）。 */
  running: RunStartItem | null;
  /** 答えを待っている承認（あれば）。 */
  waiting: ToolItem | null;
  /** いちばん新しい実行の権限（続けるときの既定に使う）。 */
  lastPermission: WorkPermission | null;
};

export function buildTimeline(events: WorkEvent[]): Timeline {
  const items: TimelineItem[] = [];
  const tools = new Map<string, ToolItem>();
  let running: RunStartItem | null = null;
  let lastPermission: WorkPermission | null = null;
  let currentRun: string | null = null;
  let n = 0;
  const key = () => `i${n++}`;

  const toolFor = (callId: string, name = '', summary = ''): ToolItem => {
    let t = tools.get(callId);
    if (!t) {
      t = { kind: 'tool', key: key(), callId, name, summary, risk: 'read', output: '' };
      tools.set(callId, t);
      items.push(t);
    }
    return t;
  };

  for (const ev of events) {
    const last = items[items.length - 1];
    switch (ev.type) {
      case 'run-start': {
        const item: RunStartItem = { kind: 'run-start', key: key(), ...ev };
        items.push(item);
        running = item;
        currentRun = ev.runId;
        if (ev.permission) lastPermission = ev.permission;
        break;
      }
      case 'run-end':
        items.push({ kind: 'run-end', key: key(), ...ev });
        running = null;
        break;
      case 'user':
        items.push({ kind: 'user', key: key(), text: ev.text, attachments: ev.attachments ?? [] });
        break;
      case 'text':
        if (last && last.kind === 'text') last.text += ev.text;
        else items.push({ kind: 'text', key: key(), text: ev.text, runId: currentRun });
        break;
      case 'reasoning':
        if (last && last.kind === 'reasoning') last.text += ev.text;
        else items.push({ kind: 'reasoning', key: key(), text: ev.text });
        break;
      case 'notice':
        items.push({ kind: 'notice', key: key(), level: ev.level, message: ev.message });
        break;
      case 'tool-call': {
        const t = toolFor(ev.callId, ev.name, ev.summary);
        t.name = ev.name;
        t.summary = ev.summary;
        t.risk = ev.risk;
        if (ev.preview) t.preview = ev.preview;
        break;
      }
      case 'approval': {
        const t = toolFor(ev.callId, ev.name);
        t.approval = {
          prompt: ev.prompt,
          choices: ev.choices,
          ...(ev.preview ? { preview: ev.preview } : {}),
        };
        break;
      }
      case 'approval-resolved': {
        const t = tools.get(ev.callId);
        if (t?.approval) t.approval.resolved = ev.decision;
        break;
      }
      case 'tool-output':
        toolFor(ev.callId).output += ev.text;
        break;
      case 'tool-result': {
        const t = toolFor(ev.callId);
        t.result = { ok: ev.ok, summary: ev.summary };
        break;
      }
    }
  }

  let waiting: ToolItem | null = null;
  if (running) {
    for (const t of tools.values()) {
      if (t.approval && !t.approval.resolved && !t.result) waiting = t;
    }
  }
  return { items, running, waiting, lastPermission };
}

export const PERMISSION_LABEL: Record<WorkPermission, string> = {
  ask: '承認する',
  autoEdit: '編集は自動',
  full: '全部自動',
};

export const PERMISSION_HINT: Record<WorkPermission, string> = {
  ask: 'ファイルの書き換え・コマンド・削除の前に、毎回たずねます（読むのは自動）。',
  autoEdit: 'ファイルの書き換えは自動で行います。コマンドと削除はたずねます。',
  full: '書き換えもコマンドも、たずねずに行います。削除だけはたずねます。',
};

/** 終わり方の言い方（CLI の describeEnd と同じ意味）。 */
export function describeEnd(reason: string): string {
  const map: Record<string, string> = {
    done: '完了',
    aborted: '止めました',
    'max-steps': '手数の上限に達したため停止',
    error: 'エラーで停止',
    denied: '拒否されたため停止',
    loop: '同じ呼び出しを繰り返したため停止',
    'context-full': '文脈に入りきらないため停止',
    truncated: '応答が長さの上限で切れたまま停止',
    interrupted: '途中で終わりました（アプリの終了など）',
  };
  return map[reason] ?? reason;
}
