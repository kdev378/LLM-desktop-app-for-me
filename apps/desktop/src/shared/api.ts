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

/** 見た目の設定。変えたらすぐ反映する。 */
export type Appearance = {
  theme: ThemeSetting;
  density: 'comfortable' | 'compact';
  /** 文字の大きさの倍率（0.8〜2）。 */
  fontScale: number;
};

export type AppInfo = {
  version: string;
  platform: string;
  ui: Appearance;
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
  /** 入っているプロジェクト（06-work-and-code.md「P8c」）。見つからないプロジェクトなら null。 */
  project: ProjectRef | null;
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
  /** 利用者の発言に付けた添付（04-chat.md「添付」）。 */
  attachments?: AttachmentView[];
};

/** 送った添付。画像の中身は readAttachment で取る。 */
export type AttachmentView = {
  kind: 'image' | 'file';
  name: string;
  bytes: number;
  /** 会話の添付の参照。画像の表示に使う。 */
  dataRef: string;
  /** テキスト系で、256KB を超えて省いた。 */
  truncated: boolean;
};

/** 付けようとしているファイル。中身は画面で読んでメインへ渡す。 */
export type AttachmentInput = { name: string; data: Uint8Array };

/**
 * 付ける前の確かめの結果。付けられないもの（PDF など）は Result の失敗で返す。
 * vision は今の接続先の「画像を読めるか」。画像を付けてよいかは画面がこれで決め、送るときにメインでも確かめる。
 */
export type AttachmentInfo = {
  kind: 'image' | 'text';
  name: string;
  bytes: number;
  truncated: boolean;
  vision: VisionSetting;
  /** 1つの発言に付けられる数（設定の attachments.perMessage）。 */
  perMessage: number;
};

/** 接続先が画像を読めるか。auto は「分からない」（機能判定では調べない。利用者が選ぶ）。 */
export type VisionSetting = 'auto' | 'yes' | 'no';

export type AttachmentRef = { conversationId: string; dataRef: string };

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
  /** 次に送るときに読ませる量。会話が空なら null。 */
  meter: ContextMeter | null;
  /** プロジェクトの会話なら、次に送るときに入れる指示と資料。 */
  project: ProjectContextView | null;
};

/**
 * 文脈の量（04-chat.md「トークン数の表示」）。
 * estimated が true なら文字数からの概算を含む（`~` を付けて出す）。
 * contextTokens はモデルの文脈長。分からなければ null（警告を出さない）。
 */
export type ContextMeter = {
  tokens: number;
  estimated: boolean;
  contextTokens: number | null;
};

/** 検索で当たった会話。snippet は本文で当たった箇所の前後（タイトルだけで当たったなら null）。 */
export type SearchResult = {
  id: string;
  title: string;
  updatedAt: string;
  snippet: string | null;
  running: boolean;
};

/**
 * ゴミ箱の中身。kind が agent なら akari run の会話、project ならプロジェクト（messageCount は一緒に移した会話の数）。
 * 見出しが読めなければ null。
 */
export type TrashItem = {
  id: string;
  title: string;
  kind: 'chat' | 'agent' | 'project' | null;
  messageCount: number;
  /** プロジェクトと一緒にゴミ箱へ移した会話（プロジェクトを戻すと一緒に戻る）。 */
  withProject: boolean;
  deletedAt: string | null;
  purgeAt: string | null;
};

export type SendRequest = {
  /** null なら新しい会話を作る。 */
  conversationId: string | null;
  text: string;
  /** 添付。1つの発言に10個、1つ 10MB まで。 */
  attachments?: AttachmentInput[];
  /** 新しい会話を作るときだけ。そのプロジェクトの会話として作る。 */
  projectId?: string | null;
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

// ---- 設定画面（docs/spec/11-roadmap.md「P7c の設計」） ----

/**
 * 鍵の状態。鍵の値そのものは画面へ返さない（docs/spec/09-security.md）。
 * saved … credentials.json に保存済み / env … 環境変数から読む（present はいま値があるか）
 */
export type KeyStatus =
  { kind: 'none' } | { kind: 'saved' } | { kind: 'env'; varName: string; present: boolean };

/** モデルごとの判定結果。 */
export type ModelCapabilityView = {
  model: string;
  tools: 'native' | 'prompted' | 'none';
  usageReported: boolean;
  contextTokens: number | null;
  probedAt: string;
};

export type EndpointView = {
  id: string;
  name: string;
  baseUrl: string;
  /** localhost 以外を指している。 */
  external: boolean;
  defaultModel: string | null;
  /** 最初の応答までの待ち上限（秒）。 */
  timeoutSec: number;
  key: KeyStatus;
  active: boolean;
  probedModel: string | null;
  probedAt: string | null;
  models: ModelCapabilityView[];
  vision: VisionSetting;
};

// ---- P7c-2: MCP・Web・記憶（効くのは akari run・対話画面・P8 の画面。今の Chat は道具を使わない） ----

export type McpTrust = 'ask' | 'readOnly' | 'full';

export type McpServerView = {
  id: string;
  name: string;
  enabled: boolean;
  transport: 'stdio' | 'http';
  /** 起動するコマンド（引数つき）か、つなぐ URL。 */
  launch: string;
  cwd: string | null;
  /** 渡す環境変数・ヘッダの名前（値は出さない）。 */
  envNames: string[];
  headerNames: string[];
  /** http で Bearer の鍵を読む環境変数。 */
  bearerEnv: string | null;
  trust: McpTrust;
  /** ok: 同意済み / missing: 同意していない / changed: 同意した後に起動する内容が変わった */
  consent: 'ok' | 'missing' | 'changed';
};

export type McpInput =
  | { transport: 'stdio'; name: string; command: string; args: string[]; trust: McpTrust }
  | { transport: 'http'; name: string; url: string; bearerEnv: string | null; trust: McpTrust };

/** 同意を求めるときに見せる文と、その内容の指紋（見せたものと保存するものが同じか確かめる）。 */
export type McpPreview = { text: string; fingerprint: string };

export type McpCheck = {
  state: 'connected' | 'failed' | 'unconsented' | 'changed' | 'disabled';
  ms: number | null;
  tools: Array<{ name: string; readOnly: boolean }>;
  error: string | null;
};

export type WebView = {
  enabled: boolean;
  consent: 'perRun' | 'once';
  provider: 'searxng' | 'tavily';
  searxngUrl: string;
  tavilyKey: KeyStatus;
};

/** Web の設定。鍵は「今のまま」「使わない」「環境変数」だけ。 */
export type WebInput = {
  enabled: boolean;
  consent: 'perRun' | 'once';
  provider: 'searxng' | 'tavily';
  searxngUrl: string;
  tavilyKey: KeyInput;
};

/** 保存する前に、同意が要るか・見せる文を確かめる。 */
export type WebPreview = { needsConsent: boolean; text: string[] };

export type WebCheckRow = { item: string; ok: boolean | null; detail: string; hint?: string };

export type MemoryView = {
  enabled: boolean;
  source: 'builtin' | 'endpoint';
  /** endpoint のとき。null は「使っている接続先と同じ」。 */
  endpointId: string | null;
  model: string | null;
};

export type MemoryInput = MemoryView;

export type BuiltinStatus = {
  models: Array<{ id: string; source: string; installed: { revision: string } | null }>;
  helper: {
    pid: number;
    model: string;
    runtime: 'node' | 'wasm';
    startedAt: string;
    fallbackReason?: string;
  } | null;
};

export type SettingsView = {
  endpoints: EndpointView[];
  mcp: McpServerView[];
  web: WebView;
  memory: MemoryView;
  ui: Appearance;
  /** 変更できない理由。null なら変更できる。 */
  readOnly: UiError | null;
  configPath: string;
  credentialsPath: string;
  /** credentials.json の権限が絞れていないなど。 */
  credentialsWarning: string | null;
  /** ログの水準（09-security.md「ログ」）。trace では会話の内容もログに残る。 */
  logLevel: LogLevelSetting;
};

export type LogLevelSetting = 'error' | 'warn' | 'info' | 'debug' | 'trace';

/** 鍵の入れ方。keep は編集のときだけ（今の鍵をそのまま使う）。 */
export type KeyInput =
  | { mode: 'keep' }
  | { mode: 'none' }
  | { mode: 'save'; value: string }
  | { mode: 'env'; varName: string };

export type EndpointInput = {
  name: string;
  baseUrl: string;
  defaultModel: string | null;
  timeoutSec: number;
  key: KeyInput;
  vision: VisionSetting;
};

export type EndpointUpdate = { id: string; input: EndpointInput };

/** 保存する前の URL と鍵で、サーバのモデル一覧を取る。 */
export type ModelListRequest = { baseUrl: string; key: KeyInput; endpointId: string | null };

export type ModelOption = {
  id: string;
  contextTokens: number | null;
  /** 名前から見て会話に使えそうか（埋め込み専用などは false）。 */
  chatLikely: boolean;
};

export type ProbeRequest = { id: string; model: string | null };

export type ProbeView = {
  reachable: boolean;
  testedModel: string | null;
  tools: 'native' | 'prompted' | 'none';
  usageReported: boolean;
  contextTokens: number | null;
  notes: string[];
  error: UiError | null;
  /** 設定へ保存したか（届かなかったときは保存しない）。 */
  saved: boolean;
};

export type ProbeResult = { probe: ProbeView; settings: SettingsView };

/** 書き出した診断。取り消したときは null。 */
export type ExportResult = { path: string; includes: string[]; excludes: string[] };

/**
 * ターミナルから CLI を呼べるようにしてあるか（09-security.md「P9 で決めたこと」）。
 * unavailable: この入れ方では使えない（ソースから / AppImage）。conflict: 置き場にほかのものがある。
 */
export type CliStatus = {
  state: 'unavailable' | 'installed' | 'not-installed' | 'conflict';
  /** リンクの場所（macOS / Linux）か、PATH に足すフォルダ（Windows）。 */
  where: string | null;
  /** 理由や次にすること。 */
  note: string | null;
  /** つなぐときに管理者のパスワードを聞かれる（macOS）。 */
  needsAdmin: boolean;
};

// ---- 作業（エージェント実行。docs/spec/11-roadmap.md「P8 の設計」） ----

/** 権限（05-agent.md「承認モデル」）。ask=承認する / autoEdit=編集は自動 / full=全部自動。 */
export type WorkPermission = 'ask' | 'autoEdit' | 'full';

export type WorkSummary = {
  id: string;
  title: string;
  workspace: string;
  updatedAt: string;
  /** 実行中なら running、承認を待っていれば waiting。 */
  state: 'running' | 'waiting' | null;
  project: ProjectRef | null;
};

/** 作業フォルダの確認の結果。始める前に「どこで、閉じ込めはあるか」を見せるため。 */
export type FolderInfo = {
  path: string;
  /** コマンドの閉じ込めの説明（「閉じ込めあり（bubblewrap）」など）。 */
  sandbox: string;
  sandboxActive: boolean;
  /** 閉じ込められないときに、コマンドを実行しない設定（agent.sandbox.mode = required）か。 */
  commandsBlocked: boolean;
};

/** 承認の前に見せるもの。差分は統一差分の文字列にして渡す。 */
export type WorkPreview =
  | { kind: 'diff'; path: string; diff: string; truncated: boolean }
  | { kind: 'command'; command: string; cwd: string }
  | { kind: 'delete'; path: string; bytes: number }
  | { kind: 'text'; text: string };

export type WorkDecision = 'allow' | 'allow-session' | 'deny' | 'abort';

export type WorkChoice = { decision: WorkDecision; label: string };

/**
 * 作業の出来事。実行中はメインから届き、開き直したときは保存した会話から作り直したものが並ぶ。
 * 画面はどちらも同じ形で受け取り、同じやり方で表示を組み立てる。
 */
export type WorkEvent =
  | {
      type: 'run-start';
      runId: string;
      workspace: string;
      model: string;
      /** 保存から作り直したときは分からない（保存していない）ので null。 */
      permission: WorkPermission | null;
      /** コマンドの閉じ込めの説明。コマンドを渡さない実行と、保存から作り直したときは null。 */
      sandbox: string | null;
      instructionFiles: string[];
    }
  | { type: 'user'; text: string; attachments?: WorkAttachmentView[] }
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | {
      type: 'tool-call';
      callId: string;
      name: string;
      summary: string;
      risk: 'read' | 'write' | 'execute';
      preview?: WorkPreview;
    }
  | {
      type: 'approval';
      callId: string;
      name: string;
      prompt: string;
      choices: WorkChoice[];
      preview?: WorkPreview;
    }
  | { type: 'approval-resolved'; callId: string; decision: WorkDecision }
  | { type: 'tool-output'; callId: string; text: string }
  | { type: 'tool-result'; callId: string; ok: boolean; summary: string }
  | { type: 'notice'; level: 'info' | 'warn'; message: string }
  | {
      type: 'run-end';
      runId: string;
      reason: string;
      changedFiles: string[];
      error: string | null;
    };

export type WorkView = {
  id: string;
  title: string;
  workspace: string;
  events: WorkEvent[];
  /** 実行中なら、その実行。 */
  running: { runId: string; waiting: boolean } | null;
  /** 保存した会話から作り直した表示か（承認のやり取りや差分は保存していないので出ない）。 */
  fromStore: boolean;
  /** この表示に含まれる最後の出来事の番号。これ以下の番号で届いた出来事は、もう入っている。 */
  seq: number;
  /** プロジェクトの作業なら、次の実行で入れる指示と資料。 */
  project: ProjectContextView | null;
};

/** seq はアプリ全体で増え続ける番号（読み込みと届いた出来事の重なりを除くため）。 */
export type WorkPush = { workId: string; seq: number; event: WorkEvent };

/**
 * 作業に付けるファイル（11-roadmap.md「P8b」）。作業フォルダのファイルはパスで渡し、メインが送るときに読む。
 * 作業フォルダの外から付けたもの（ボタン・OS からのドラッグ）は、画面が読んだ中身を渡す。どちらもテキストだけ。
 */
export type WorkAttachmentInput =
  { kind: 'workspace'; path: string } | { kind: 'data'; name: string; data: Uint8Array };

/** 付けたファイルの表示。name は作業フォルダのファイルなら相対パス。 */
export type WorkAttachmentView = { name: string; bytes: number; truncated: boolean };

export type StartWorkRequest = {
  workspace: string;
  permission: WorkPermission;
  prompt: string;
  attachments?: WorkAttachmentInput[];
  /** そのプロジェクトの作業として始める。 */
  projectId?: string | null;
};
export type ContinueWorkRequest = {
  workId: string;
  permission: WorkPermission;
  prompt: string;
  attachments?: WorkAttachmentInput[];
};
export type StartWorkResult = { workId: string; runId: string };
export type ApproveRequest = {
  workId: string;
  callId: string;
  decision: WorkDecision;
  /** 拒否の理由。モデルへ渡る。 */
  feedback?: string;
};
export type RunRef = { workId: string; runId: string };
export type UndoView = { restored: string[]; skipped: Array<{ path: string; reason: string }> };
export type FileDiffView = { path: string; diff: string; note?: string };

// ---- Code の画面（P8b） ----

export type GitMark = 'M' | 'A' | 'D' | 'R' | '?' | 'U';

/** 作業フォルダのファイル一覧と git の様子。git のリポジトリでなければ git は null。 */
export type CodeListing = {
  root: string;
  /** 作業フォルダからの相対パス（`/` 区切り）。git が無視するものは入らない。 */
  files: string[];
  truncated: boolean;
  git: { branch: string | null; changes: Array<{ path: string; status: GitMark }> } | null;
  gitProblem?: string;
};

export type CodeDiffView = { diff: string; truncated: boolean; untracked: string[]; note?: string };

export type FileRef = { workspace: string; path: string };

/** 読むだけの表示。text が null なら note に理由（バイナリ・秘密のファイルなど）。 */
export type CodeFileView = {
  path: string;
  text: string | null;
  bytes: number;
  truncated: boolean;
  note?: string;
};

/** 「このファイルへ適用」。応答を出した実行の変更記録に入れる。 */
export type ApplyRequest = { workId: string; runId: string; path: string; content: string };
export type ApplyPreviewView = {
  path: string;
  exists: boolean;
  diff: string;
  truncated: boolean;
  unchanged: boolean;
  /** 見せたときの中身の印。書くときに変わっていないか確かめる。 */
  expected: string | null;
};
export type ApplyConfirm = ApplyRequest & { expected: string | null };
export type ApplyResult = { path: string; changedFiles: string[] };

// ---- プロジェクト（06-work-and-code.md「P8c」、07-data.md「プロジェクト」） ----

export type ProjectRef = { id: string; name: string };
export type ProjectSummary = ProjectRef & { conversationCount: number };

/** 次に送るときに入れる指示と資料（送られるものを見せるため）。 */
export type ProjectContextView = {
  projectId: string;
  projectName: string;
  hasInstructions: boolean;
  files: Array<{ name: string; bytes: number; truncated: boolean }>;
  totalBytes: number;
  /** 入れなかった資料と理由（合計の上限を超えた等）。 */
  excluded: Array<{ name: string; reason: string }>;
};

export type ProjectFileView = {
  id: string;
  name: string;
  bytes: number;
  includeByDefault: boolean;
  /** この版で送れる種類か（知らない種類は残すが送らない）。 */
  supported: boolean;
};

export type ProjectConversationView = {
  id: string;
  title: string;
  kind: 'chat' | 'agent';
  updatedAt: string;
  running: boolean;
};

export type ProjectDefaultsView = {
  endpointId: string | null;
  model: string | null;
  permission: WorkPermission | null;
};

export type ProjectView = {
  id: string;
  name: string;
  description: string;
  instructions: string;
  workspace: string | null;
  defaults: ProjectDefaultsView;
  files: ProjectFileView[];
  conversations: ProjectConversationView[];
  context: ProjectContextView;
  /** 新しい版で保存されたもの。変えられない。 */
  readOnly: boolean;
};

export type ProjectInput = {
  name: string;
  description: string;
  instructions: string;
  workspace: string | null;
  defaults: ProjectDefaultsView;
};

export type ProjectFileRef = { id: string; fileId: string };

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
  /** タイトルと本文を部分一致で探す（デスクトップの会話だけ）。 */
  searchConversations(query: string): Promise<Result<SearchResult[]>>;
  /** ゴミ箱へ移す。生成中の会話は移せない。 */
  trashConversation(id: string): Promise<Result<null>>;
  listTrash(): Promise<Result<TrashItem[]>>;
  /** ゴミ箱から元に戻す。戻した後のゴミ箱の中身を返す。 */
  restoreConversation(id: string): Promise<Result<TrashItem[]>>;
  /** プロジェクトを、一緒に移した会話ごと戻す。 */
  restoreProject(id: string): Promise<Result<TrashItem[]>>;
  /** ゴミ箱を空にする。confirm に「削除」と打ったものを渡す（取り違えの防止）。 */
  emptyTrash(confirm: string): Promise<Result<{ removed: number }>>;
  checkAttachment(input: AttachmentInput): Promise<Result<AttachmentInfo>>;
  readAttachment(ref: AttachmentRef): Promise<Result<{ mimeType: string; data: Uint8Array }>>;
  settings(): Promise<Result<SettingsView>>;
  addEndpoint(input: EndpointInput): Promise<Result<SettingsView>>;
  updateEndpoint(req: EndpointUpdate): Promise<Result<SettingsView>>;
  /** 接続先を消す。この接続先のために保存した鍵も消す（ほかの接続先が使っていなければ）。 */
  removeEndpoint(id: string): Promise<Result<SettingsView>>;
  useEndpoint(id: string): Promise<Result<SettingsView>>;
  listModels(req: ModelListRequest): Promise<Result<ModelOption[]>>;
  probeEndpoint(req: ProbeRequest): Promise<Result<ProbeResult>>;
  setAppearance(patch: Partial<Appearance>): Promise<Result<SettingsView>>;
  /** ターミナルから CLI を呼べるようにしてあるか。 */
  cliStatus(): Promise<Result<CliStatus>>;
  /** ターミナルから akari で呼べるようにする。 */
  installCli(): Promise<Result<CliStatus>>;
  /** 上の取り消し。自分が置いたものだけを消す。 */
  uninstallCli(): Promise<Result<CliStatus>>;
  /** ログの水準を変える。再起動なしで効く。 */
  setLogLevel(level: LogLevelSetting): Promise<Result<SettingsView>>;
  /** 保存先を選ぶ画面を出して、診断を書き出す。取り消したら null。 */
  exportDiagnostics(): Promise<Result<ExportResult | null>>;
  /** 追加する内容（input）か、登録済みのもの（id）について、同意の文を作る。何も保存しない。 */
  mcpPreview(req: { input: McpInput } | { id: string }): Promise<Result<McpPreview>>;
  /** 同意して追加する。fingerprint は mcpPreview で見せたもの。 */
  mcpAdd(req: { input: McpInput; fingerprint: string }): Promise<Result<SettingsView>>;
  /** 同意し直す。 */
  mcpConsent(req: { id: string; fingerprint: string }): Promise<Result<SettingsView>>;
  mcpUpdate(req: {
    id: string;
    enabled?: boolean;
    trust?: McpTrust;
  }): Promise<Result<SettingsView>>;
  mcpRemove(id: string): Promise<Result<SettingsView>>;
  /** つないでみて、道具の件数を数える（同意していなければ起動しない）。 */
  mcpCheck(id: string): Promise<Result<McpCheck>>;
  webPreview(input: WebInput): Promise<Result<WebPreview>>;
  /** agreedText は webPreview で見せた文（同意が要らなければ null）。 */
  webUpdate(req: { input: WebInput; agreedText: string | null }): Promise<Result<SettingsView>>;
  /** 届くかの確認（akari web doctor と同じ。検索を1回投げる）。 */
  webCheck(): Promise<Result<WebCheckRow[]>>;
  memoryUpdate(input: MemoryInput): Promise<Result<SettingsView>>;
  builtinStatus(): Promise<Result<BuiltinStatus>>;
  /** 作業（akari run と同じ会話）の一覧。新しい順。 */
  listWork(): Promise<Result<WorkSummary[]>>;
  openWork(id: string): Promise<Result<WorkView>>;
  /** 最近の作業フォルダ（作業の会話から。いまもあるものだけ）。 */
  recentFolders(): Promise<Result<string[]>>;
  /** OS のフォルダ選びを出す。取り消したら null。 */
  pickFolder(): Promise<Result<FolderInfo | null>>;
  checkFolder(path: string): Promise<Result<FolderInfo>>;
  startWork(req: StartWorkRequest): Promise<Result<StartWorkResult>>;
  continueWork(req: ContinueWorkRequest): Promise<Result<StartWorkResult>>;
  approveWork(req: ApproveRequest): Promise<Result<null>>;
  stopWork(workId: string): Promise<Result<null>>;
  /** その実行の変更を元に戻す。戻した / 戻せなかったを1件ずつ返す。 */
  undoWork(ref: RunRef): Promise<Result<UndoView>>;
  diffWork(ref: RunRef): Promise<Result<FileDiffView[]>>;
  previewApply(req: ApplyRequest): Promise<Result<ApplyPreviewView>>;
  applyCode(req: ApplyConfirm): Promise<Result<ApplyResult>>;
  listCodeFiles(workspace: string): Promise<Result<CodeListing>>;
  codeDiff(workspace: string): Promise<Result<CodeDiffView | null>>;
  readCodeFile(ref: FileRef): Promise<Result<CodeFileView>>;
  checkWorkFile(ref: FileRef): Promise<Result<WorkAttachmentView>>;
  listProjects(): Promise<Result<ProjectSummary[]>>;
  openProject(id: string): Promise<Result<ProjectView>>;
  createProject(name: string): Promise<Result<ProjectView>>;
  updateProject(req: { id: string; input: ProjectInput }): Promise<Result<ProjectView>>;
  /** 資料を足す（テキストだけ）。 */
  addProjectFile(req: { id: string; file: AttachmentInput }): Promise<Result<ProjectView>>;
  /** 資料を外す（コピーを消す。元のファイルには触らない）。 */
  removeProjectFile(ref: ProjectFileRef): Promise<Result<ProjectView>>;
  setProjectFileIncluded(req: ProjectFileRef & { include: boolean }): Promise<Result<ProjectView>>;
  readProjectFile(
    ref: ProjectFileRef,
  ): Promise<Result<{ name: string; text: string; truncated: boolean }>>;
  /** ゴミ箱へ移す。中の会話も一緒に移る。 */
  trashProject(id: string): Promise<Result<null>>;
  /** 次に送るときに入れる指示と資料（新しい会話を始める前の表示用）。 */
  projectContext(id: string): Promise<Result<ProjectContextView>>;
  /** 会話をプロジェクトへ移す。null ならプロジェクトから外す。 */
  moveConversation(req: {
    conversationId: string;
    projectId: string | null;
  }): Promise<Result<null>>;
  onWorkEvent(listener: (push: WorkPush) => void): () => void;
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
  searchConversations: 'akari:conversations:search',
  trashConversation: 'akari:conversations:trash',
  listTrash: 'akari:trash:list',
  restoreConversation: 'akari:trash:restore',
  emptyTrash: 'akari:trash:empty',
  checkAttachment: 'akari:attachments:check',
  readAttachment: 'akari:attachments:read',
  chatEvent: 'akari:chat-event',
  settings: 'akari:settings:get',
  addEndpoint: 'akari:settings:endpoint-add',
  updateEndpoint: 'akari:settings:endpoint-update',
  removeEndpoint: 'akari:settings:endpoint-remove',
  useEndpoint: 'akari:settings:endpoint-use',
  listModels: 'akari:settings:models',
  probeEndpoint: 'akari:settings:probe',
  setAppearance: 'akari:settings:appearance',
  setLogLevel: 'akari:settings:log-level',
  cliStatus: 'akari:cli:status',
  installCli: 'akari:cli:install',
  uninstallCli: 'akari:cli:uninstall',
  exportDiagnostics: 'akari:settings:export-diagnostics',
  mcpPreview: 'akari:settings:mcp-preview',
  mcpAdd: 'akari:settings:mcp-add',
  mcpConsent: 'akari:settings:mcp-consent',
  mcpUpdate: 'akari:settings:mcp-update',
  mcpRemove: 'akari:settings:mcp-remove',
  mcpCheck: 'akari:settings:mcp-check',
  webPreview: 'akari:settings:web-preview',
  webUpdate: 'akari:settings:web-update',
  webCheck: 'akari:settings:web-check',
  memoryUpdate: 'akari:settings:memory-update',
  builtinStatus: 'akari:settings:builtin-status',
  listWork: 'akari:work:list',
  openWork: 'akari:work:open',
  recentFolders: 'akari:work:recent-folders',
  pickFolder: 'akari:work:pick-folder',
  checkFolder: 'akari:work:check-folder',
  startWork: 'akari:work:start',
  continueWork: 'akari:work:continue',
  approveWork: 'akari:work:approve',
  stopWork: 'akari:work:stop',
  undoWork: 'akari:work:undo',
  diffWork: 'akari:work:diff',
  previewApply: 'akari:work:preview-apply',
  applyCode: 'akari:work:apply',
  listCodeFiles: 'akari:code:files',
  codeDiff: 'akari:code:diff',
  readCodeFile: 'akari:code:read',
  checkWorkFile: 'akari:code:check-file',
  restoreProject: 'akari:trash:restore-project',
  listProjects: 'akari:projects:list',
  openProject: 'akari:projects:open',
  createProject: 'akari:projects:create',
  updateProject: 'akari:projects:update',
  addProjectFile: 'akari:projects:file-add',
  removeProjectFile: 'akari:projects:file-remove',
  setProjectFileIncluded: 'akari:projects:file-include',
  readProjectFile: 'akari:projects:file-read',
  trashProject: 'akari:projects:trash',
  projectContext: 'akari:projects:context',
  moveConversation: 'akari:projects:move',
  workEvent: 'akari:work-event',
} as const;
