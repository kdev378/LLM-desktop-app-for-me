import { z } from 'zod';

/**
 * 設定の形と有効範囲。仕様: docs/spec/03-config.md
 * ここが設定項目の正本。ドキュメントの表と食い違ったら、両方直す。
 */

export const CONFIG_SCHEMA_VERSION = 1;

const urlWithScheme = z
  .string()
  .trim()
  .min(1, 'ベースURLが空です')
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'http:// または https:// で始まるURLを入れてください')
  .transform((v) => v.replace(/\/+$/, '')); // 末尾スラッシュは除去して保存

/** 1つのモデルに対する判定結果。ツール対応はモデルごとに変わる。 */
export const modelCapabilitySchema = z.object({
  tools: z.enum(['native', 'prompted', 'none']),
  usageReported: z.boolean().default(false),
  streamsToolCalls: z.boolean().default(false),
  /** そのモデルの文脈長。分からなければ null（docs/spec/16-context.md）。 */
  contextTokens: z.number().int().min(256).nullable().default(null),
  probedAt: z.string(),
});

export const capabilitiesSchema = z.object({
  tools: z.enum(['auto', 'native', 'prompted', 'none']).default('auto'),
  vision: z.enum(['auto', 'yes', 'no']).default('auto'),
  usageReported: z.boolean().default(false),
  streamsToolCalls: z.boolean().default(false),
  probedAt: z.string().nullable().default(null),
  probedModel: z.string().nullable().default(null),
  /**
   * モデルごとの判定結果。モデルを行き来しても判定し直さないため。
   * 上の tools/probedModel は「最後に判定したモデル」の写しで、表示用に残している。
   */
  byModel: z.record(modelCapabilitySchema).default({}),
  /**
   * この接続先は、履歴の応答に思考（reasoning_content）も付けるよう求めた（400/422 で知った）。
   * 覚えておき、送るたびの「断られる → 送り直す」を繰り返さない。判定し直すと消える（docs/spec/02-provider.md）。
   */
  replayReasoning: z.boolean().default(false),
});

export const endpointSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1, '表示名を入れてください'),
  baseUrl: urlWithScheme,
  /** 鍵そのものではなく参照。'env:NAME' か、credentials.json のキー名。 */
  apiKeyRef: z.string().nullable().default(null),
  defaultModel: z.string().nullable().default(null),
  headers: z.record(z.string()).default({}),
  /**
   * リクエストを出してから最初のトークンが来るまでの上限。
   * ローカルのサーバはモデルの読み込みと入力の処理を先に済ませるため、
   * 小さいモデルでも数分かかることがある。
   */
  timeoutMs: z.number().int().min(1000).max(3600000).default(300000),
  capabilities: capabilitiesSchema.default({}),
  /** 外部（localhost以外）への送信に同意済みか。docs/spec/09-security.md */
  externalConsent: z.boolean().default(false),
});

export const generationSchema = z.object({
  /**
   * 思考（reasoning）の量。docs/spec/02-provider.md「思考量の指定」
   * auto はサーバに任せる（何も送らない）。
   */
  reasoning: z.enum(['auto', 'off', 'low', 'medium', 'high']).default('auto'),
  temperature: z.number().min(0).max(2).default(0.7),
  topP: z.number().min(0).max(1).default(1),
  maxTokens: z.number().int().min(1).nullable().default(null),
});

export const agentSchema = z.object({
  permissionMode: z.enum(['ask', 'autoEdit', 'full']).default('ask'),
  /**
   * 道具の渡し方（docs/spec/02-provider.md）。
   * auto     … 判定結果に従う。判定できなければ both
   * native   … 関数呼び出しだけ
   * prompted … 本文のブロックだけ
   * both     … 両方受け付ける
   */
  toolsMode: z.enum(['auto', 'native', 'prompted', 'both']).default('auto'),
  maxSteps: z.number().int().min(1).max(200).default(25),
  commandTimeoutMs: z.number().int().min(1000).max(1800000).default(120000),
  toolOutputLimitBytes: z.number().int().min(1000).max(10000000).default(100000),
  allowedCommands: z.array(z.string()).default([]),
  /**
   * 承認待ちの上限（ミリ秒）。過ぎたら拒否として扱う。null は無期限。
   * 外部ツール（ハーネスAPI）が落ちたまま実行が残るのを避けたいときに有限にする。docs/spec/12-harness-api.md
   */
  approvalTimeoutMs: z.number().int().min(1000).max(86_400_000).nullable().default(null),
  /** コマンドの閉じ込め。docs/spec/05-agent.md「コマンドの閉じ込め」 */
  sandbox: z
    .object({
      /** auto … 使えれば使う / required … 使えなければコマンドを実行しない / off … 使わない */
      mode: z.enum(['auto', 'required', 'off']).default('auto'),
      /** 既定のキャッシュに加えて、書き込みを許す場所。~ で始めてよい。 */
      allowWrite: z.array(z.string().min(1)).default([]),
      /** 作業フォルダの中の秘密のファイル（.env など）を読めるようにする。 */
      allowWorkspaceSecrets: z.boolean().default(false),
      network: z.boolean().default(true),
    })
    .default({}),
  /**
   * 一致したら承認画面すら出さずに拒否する。docs/spec/05-agent.md
   * git の履歴を書き換える操作は、gitTools を有効にしても通さない。
   */
  deniedCommands: z
    .array(z.string())
    .default([
      'rm -rf /',
      'mkfs',
      'dd if=',
      'shutdown',
      'reboot',
      ':(){',
      'git push --force',
      'git push -f',
      'git reset --hard',
      'git commit --amend',
      'git rebase',
      'git filter-branch',
    ]),
});

/**
 * MCP サーバの認証。docs/spec/13-mcp.md「認証（OAuth を後から足す前提）」
 * 種類（type）で分ける。oauth は後から足す（ここに種類を1つ足すだけで、ほかの形は変わらない）。
 */
export const mcpAuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  /** 固定の鍵を Authorization: Bearer で送る。token は 'env:NAME'（環境変数から）か、そのままの値。 */
  z.object({ type: z.literal('bearer'), token: z.string().min(1) }),
]);

/** MCP サーバの登録。docs/spec/13-mcp.md「使う側」 */
export const mcpServerSchema = z
  .object({
    id: z.string().min(1),
    /** 道具名の接頭辞（mcp__<名前>__）にも使う。 */
    name: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/, '名前は英数字・_・- の32文字まで'),
    enabled: z.boolean().default(true),
    transport: z.enum(['stdio', 'http']),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    /** 子プロセスに渡す環境変数。値は 'env:NAME' で、Akari の環境変数から引ける。 */
    env: z.record(z.string()).default({}),
    cwd: z.string().nullable().default(null),
    url: z.string().url().optional(),
    /** HTTP のヘッダ。値は 'env:NAME' で書ける。 */
    headers: z.record(z.string()).default({}),
    auth: mcpAuthSchema.default({ type: 'none' }),
    startupTimeoutMs: z.number().int().min(1000).max(300_000).default(15_000),
    toolTimeoutMs: z.number().int().min(1000).max(3_600_000).default(60_000),
    /** ask … 毎回承認 / readOnly … 読み取りの注釈がある道具だけ自動 / full … 全部自動（権限モードとの厳しいほう） */
    trust: z.enum(['ask', 'readOnly', 'full']).default('ask'),
    /** 利用者が同意したときの、起動する内容の指紋。無い・合わなければ起動しない。 */
    consent: z.object({ fingerprint: z.string(), at: z.string() }).nullable().default(null),
  })
  .refine((s) => (s.transport === 'stdio' ? !!s.command : !!s.url), {
    message: 'stdio には command、http には url が要ります',
  });

/** ハーネスAPI（akari serve）。docs/spec/12-harness-api.md */
export const serverSchema = z.object({
  port: z.number().int().min(1024).max(65535).default(7801),
  /** ブラウザからの要求を許すオリジン。空なら全拒否。 */
  allowOrigins: z.array(z.string()).default([]),
  /**
   * 真のときだけ HTTP から permissionMode "full" を受け付ける。
   * コマンドがまだ作業フォルダに閉じ込められていないため、既定では受け付けない。
   */
  allowFullPermission: z.boolean().default(false),
});

export const uiSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']).default('system'),
  style: z.enum(['modern', 'classic']).default('modern'),
  density: z.enum(['comfortable', 'compact']).default('comfortable'),
  fontScale: z.number().min(0.8).max(2).default(1),
});

/**
 * デスクトップの会話の添付（docs/spec/04-chat.md「添付」）。画面には出さない。
 * 単位は打ちやすさを優先して MB / KB（1KB = 1024 バイト）。
 */
export const attachmentsSchema = z.object({
  /** 1つのファイルの大きさの上限。画像は丸ごと送るので、大きいほど送る量も増える。 */
  maxFileMB: z.number().int().min(1).max(100).default(10),
  /** テキスト系で、本文に入れて送る量。超えた分は省き、省いたと書く。 */
  textLimitKB: z.number().int().min(1).max(4096).default(256),
  /** 1つの発言に付けられる数。 */
  perMessage: z.number().int().min(1).max(50).default(10),
});

export const loggingSchema = z.object({
  level: z.enum(['error', 'warn', 'info', 'debug', 'trace']).default('info'),
  retainDays: z.number().int().min(1).max(365).default(14),
});

/** 文脈の管理と圧縮（docs/spec/16-context.md「設定のまとめ」）。 */
export const contextSchema = z.object({
  /** auto なら圧縮する。off なら圧縮せず、入りきらなければ止める。 */
  mode: z.enum(['auto', 'off']).default('auto'),
  /** 文脈長の何割を超えたら圧縮するか（文脈長が分かるとき）。 */
  compactAtRatio: z.number().min(0.3).max(0.95).default(0.7),
  /** 文脈長が分からないときの絶対値。 */
  compactAtTokens: z.number().int().min(1000).default(12000),
  /** 生のまま残す直近の手数（モデルの応答1回とその道具の結果で1手）。 */
  keepRecentTurns: z.number().int().min(1).max(20).default(3),
  /** 圧縮に使うモデル。null なら実行と同じ。同じ接続先のモデル名。 */
  digestModel: z.string().min(1).nullable().default(null),
  /**
   * 圧縮の呼び出しで、要約の本文（4096トークン）とは別に取る思考の枠（トークン）。
   * 思考を止められないモデルが、思考だけで応答の上限を使い切らないため。文脈長の範囲で取る。
   */
  digestReasoningTokens: z.number().int().min(0).max(131_072).default(8192),
});

/** 記憶（ベクトル索引）。docs/spec/14-memory.md「設定」 */
export const memorySchema = z.object({
  /** 索引があれば使う。false なら、索引があっても使わない。 */
  enabled: z.boolean().default(true),
  embedding: z
    .object({
      /** builtin … Akari が動かす内蔵のモデル（版を固定）/ endpoint … OpenAI 互換の接続先。将来 lan を足す */
      source: z.enum(['builtin', 'endpoint']).default('builtin'),
      /** endpoint のとき。null なら生成と同じ（選択中の）接続先。 */
      endpointId: z.string().nullable().default(null),
      /** endpoint のときのモデル名。null なら索引を作れない（推測しない）。 */
      model: z.string().min(1).nullable().default(null),
    })
    .default({}),
  /** 埋め込みの係が、使われずにこの時間たったら終わる。 */
  helperIdleMs: z.number().int().min(10_000).max(86_400_000).default(600_000),
  /** 実行の最初に自動で更新する、変わったファイルの上限。超えたら促すだけ。0 で自動更新しない。 */
  autoUpdateMaxFiles: z.number().int().min(0).max(10_000).default(50),
  maxFileBytes: z
    .number()
    .int()
    .min(1024)
    .max(64 * 1024 * 1024)
    .default(1_048_576),
  chunkChars: z.number().int().min(200).max(20_000).default(1200),
  overlapChars: z.number().int().min(0).max(5000).default(200),
  batchSize: z.number().int().min(1).max(256).default(16),
  topK: z.number().int().min(1).max(30).default(8),
});

/** Web 検索とページ取得。docs/spec/15-web.md。既定は無効 */
export const webSchema = z.object({
  enabled: z.boolean().default(false),
  /** perRun … 実行ごとに最初の検索で聞く / once … 有効にしたときの同意で済ませる（検索語は毎回出す） */
  consent: z.enum(['perRun', 'once']).default('perRun'),
  search: z
    .object({
      provider: z.enum(['searxng', 'tavily']).default('searxng'),
      /** SearXNG の場所。Tavily では使わない。 */
      url: urlWithScheme.default('http://localhost:8888'),
      /** Tavily の鍵の参照。'env:NAME' か credentials.json のキー名。 */
      apiKeyRef: z.string().nullable().default(null),
      count: z.number().int().min(1).max(10).default(5),
    })
    .default({}),
  fetch: z
    .object({
      maxBytes: z
        .number()
        .int()
        .min(1024)
        .max(16 * 1024 * 1024)
        .default(524_288),
      /** モデルへ1回に渡す文字数。続きは start で頼む。 */
      maxChars: z.number().int().min(1000).max(200_000).default(10_000),
      timeoutMs: z.number().int().min(1000).max(300_000).default(20_000),
      maxRedirects: z.number().int().min(0).max(10).default(3),
      userAgent: z.string().min(1).default('Akari/0.1 (+local tool)'),
      /** 内部のアドレスに解決されても取ってよいホスト名（その下の名前も）。 */
      privateHosts: z.array(z.string().min(1)).default([]),
      /** 取らないホスト（その下の名前も）。 */
      deniedHosts: z.array(z.string().min(1)).default([]),
    })
    .default({}),
});

export const configSchema = z.object({
  schemaVersion: z.number().int().default(CONFIG_SCHEMA_VERSION),
  endpoints: z.array(endpointSchema).default([]),
  activeEndpointId: z.string().nullable().default(null),
  generation: generationSchema.default({}),
  agent: agentSchema.default({}),
  context: contextSchema.default({}),
  ui: uiSchema.default({}),
  attachments: attachmentsSchema.default({}),
  logging: loggingSchema.default({}),
  concurrency: z
    .object({ maxParallelRuns: z.number().int().min(1).max(16).default(4) })
    .default({}),
  server: serverSchema.default({}),
  mcpServers: z.array(mcpServerSchema).default([]),
  memory: memorySchema.default({}),
  web: webSchema.default({}),
});

export type Config = z.infer<typeof configSchema>;
export type Endpoint = z.infer<typeof endpointSchema>;
export type EndpointCapabilities = z.infer<typeof capabilitiesSchema>;
export type ModelCapability = z.infer<typeof modelCapabilitySchema>;
export type GenerationSettings = z.infer<typeof generationSchema>;
export type AttachmentSettings = z.infer<typeof attachmentsSchema>;
export type AgentSettings = z.infer<typeof agentSchema>;
export type ContextSettings = z.infer<typeof contextSchema>;
export type ServerSettings = z.infer<typeof serverSchema>;
export type SandboxSettings = AgentSettings['sandbox'];
export type McpServerConfig = z.infer<typeof mcpServerSchema>;
export type McpAuth = z.infer<typeof mcpAuthSchema>;
export type MemorySettings = z.infer<typeof memorySchema>;
export type WebSettings = z.infer<typeof webSchema>;
export type PermissionMode = AgentSettings['permissionMode'];

export function defaultConfig(): Config {
  return configSchema.parse({});
}

export const credentialsSchema = z.object({
  schemaVersion: z.number().int().default(1),
  keys: z.record(z.string()).default({}),
});
export type Credentials = z.infer<typeof credentialsSchema>;

/** zod のエラーを、どの項目がなぜ駄目かの1行ずつに直す。 */
export function describeIssues(err: z.ZodError): string[] {
  return err.issues.map((i) => {
    const at = i.path.length > 0 ? i.path.join('.') : '(全体)';
    return `${at}: ${i.message}`;
  });
}
