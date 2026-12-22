/**
 * 画面（renderer）とメインプロセスの取り決め。型と、IPC のチャンネル名だけを置く。
 * 画面は core を直接 import しない（docs/spec/01-architecture.md）。ここにある形だけを知る。
 *
 * 画面が呼べるのは window.akari の関数だけ。preload がこの形で露出する。
 */

/** 呼び出しの結果。失敗は例外ではなく値で返す（IPC 越しの例外は文言が崩れるため）。 */
export type Result<T> = { ok: true; value: T } | { ok: false; error: UiError };

/** 画面に出す失敗。原因の1行と、できれば対処。詳細は展開して見せる。 */
export type UiError = {
  message: string;
  hint?: string;
  detail?: string;
};

export type ThemeSetting = 'light' | 'dark' | 'system';

export type AppInfo = {
  version: string;
  platform: string;
  ui: { theme: ThemeSetting; density: 'comfortable' | 'compact'; fontScale: number };
  /** 今の接続先。未登録・読めないときは null と、その理由。 */
  endpoint: { name: string; model: string | null; external: boolean } | null;
  endpointProblem: UiError | null;
  /** 設定の問題。黙って既定で動かさず、画面に出す。 */
  configProblems: string[];
};

export type ConversationSummary = {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  running: boolean;
};

export type DisplayError = {
  message: string;
  kind: string;
  status?: number;
  /** サーバの返した本文の先頭（伏字化済み）。詳細として畳んで見せる。 */
  detail?: string;
};

export type DisplayMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  reasoning?: string;
  createdAt: string;
  model?: string;
  durationMs?: number;
  outputTokens?: number;
  /** 止まり方。aborted は利用者が止めたか、アプリが途中で終わった。 */
  finishReason?: string;
  /** アプリ（プロセス）が途中で終わったため、ここで止まっている。 */
  interrupted?: boolean;
  error?: DisplayError;
  /** 同じ位置に版が複数あるとき（編集・再生成でできた兄弟）。index は 1 から。 */
  branch?: { index: number; count: number; prevId?: string; nextId?: string };
  canEdit?: boolean;
  canRegenerate?: boolean;
  /** 止まった応答で、続きを書ける（停止・アプリの終了・長さの上限）。 */
  canContinue?: boolean;
};

/** 実行中の生成。画面を再読み込みしても、ここから表示を戻せる。 */
export type RunState = {
  runId: string;
  conversationId: string;
  /** queued: 同時実行の上限で待っている / waiting: 最初の文字を待っている / streaming: 届いている */
  phase: 'queued' | 'waiting' | 'streaming';
  startedAt: number;
  /** 今回の利用者の発言。再生成と「続ける」では空（吹き出しを出さない）。 */
  userText: string;
  /** 応答の本文。「続ける」では、止まった応答の本文から始まる。 */
  text: string;
  reasoning: string;
};

export type ConversationView = {
  id: string;
  title: string;
  readOnly: boolean;
  messages: DisplayMessage[];
  problems: string[];
  run: RunState | null;
};

export type SendRequest = {
  /** null なら新しい会話を作る。 */
  conversationId: string | null;
  text: string;
};

export type SendResult = { conversationId: string; runId: string };

/** 会話の中の1件を指す（再生成・「続ける」・枝の切り替え）。 */
export type MessageRequest = { conversationId: string; messageId: string };

/** 自分の発言を書き直して送り直す。 */
export type EditRequest = MessageRequest & { text: string };

export type RunEndReason = 'done' | 'aborted' | 'error';

export type ChatEvent =
  | { type: 'started'; run: RunState }
  | { type: 'phase'; runId: string; conversationId: string; phase: RunState['phase'] }
  | { type: 'text'; runId: string; conversationId: string; text: string }
  | { type: 'reasoning'; runId: string; conversationId: string; text: string }
  | { type: 'notice'; runId: string; conversationId: string; message: string }
  | {
      type: 'ended';
      runId: string;
      conversationId: string;
      reason: RunEndReason;
      /** 接続先に届いたか。届かなかった失敗なら false（状態ランプを赤にする）。 */
      reachable: boolean;
    };

export type AkariApi = {
  info(): Promise<Result<AppInfo>>;
  listConversations(): Promise<Result<ConversationSummary[]>>;
  openConversation(id: string): Promise<Result<ConversationView>>;
  send(req: SendRequest): Promise<Result<SendResult>>;
  stop(runId: string): Promise<Result<null>>;
  editMessage(req: EditRequest): Promise<Result<SendResult>>;
  regenerate(req: MessageRequest): Promise<Result<SendResult>>;
  continueMessage(req: MessageRequest): Promise<Result<SendResult>>;
  /** 表示する枝を、指定した版（とその枝のいちばん新しい続き）に切り替える。 */
  selectBranch(req: MessageRequest): Promise<Result<ConversationView>>;
  /** http / https / mailto だけを既定のブラウザ等で開く。それ以外は開かない。 */
  openExternal(url: string): Promise<Result<null>>;
  copyText(text: string): Promise<Result<null>>;
  /** 生成の出来事を受け取る。戻り値を呼ぶと購読をやめる。 */
  onChatEvent(listener: (event: ChatEvent) => void): () => void;
};

/**
 * IPC のチャンネル名。メインはこの一覧だけを受け付ける。
 * preload は閉じ込め（sandbox）の中で動き、ほかのファイルを読み込めないため、
 * 同じ値を書き写し、型でこの一覧と一致することを確かめる。
 */
export const CHANNELS = {
  info: 'akari:info',
  listConversations: 'akari:conversations:list',
  openConversation: 'akari:conversations:open',
  send: 'akari:chat:send',
  stop: 'akari:chat:stop',
  edit: 'akari:chat:edit',
  regenerate: 'akari:chat:regenerate',
  continueMessage: 'akari:chat:continue',
  selectBranch: 'akari:conversations:select-branch',
  openExternal: 'akari:open-external',
  copyText: 'akari:copy-text',
  chatEvent: 'akari:chat-event',
} as const;
