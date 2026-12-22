import os from 'node:os';
import {
  McpHub,
  builtinModelStatus,
  configSchema,
  consentState,
  describeIssues,
  describeLaunch,
  describeWebEnable,
  diagnoseWeb,
  loadConfig,
  loadCredentials,
  mcpFingerprint,
  mcpServerSchema,
  shortId,
  updateConfig,
  withConsent,
  type Config,
  type Logger,
  type McpServerConfig,
  type WebSettings,
} from '@akari/core';
import type {
  BuiltinStatus,
  KeyInput,
  KeyStatus,
  McpCheck,
  McpInput,
  McpPreview,
  McpServerView,
  McpTrust,
  MemoryInput,
  MemoryView,
  WebCheckRow,
  WebInput,
  WebPreview,
  WebView,
} from '../shared/api.js';
import { UserFacingError } from './chat.js';

/**
 * 設定画面の MCP・Web・記憶（docs/spec/11-roadmap.md「P7c の設計」の P7c-2）。
 * 効くのは akari run・対話画面・P8 の画面。今のデスクトップの Chat は道具を使わない。
 *
 * 同意が要る変更（MCP の追加・同意し直し、Web を有効にする・送り先を変える）は、
 * 画面に見せた文（MCP は内容の指紋）を一緒に受け取り、メインで作り直したものと一致したときだけ保存する。
 * 見せたものと違う内容を、同意したことにしないため。
 */

export class ToolSettings {
  constructor(
    private readonly root: string,
    private readonly logger: Logger,
  ) {}

  // ---- MCP ----

  async mcpPreview(req: { input: McpInput } | { id: string }): Promise<McpPreview> {
    if ('id' in req) {
      const { config } = await loadConfig(this.root);
      const server = requireServer(config, req.id);
      return { text: describeLaunch(server), fingerprint: mcpFingerprint(server) };
    }
    const { config } = await loadConfig(this.root);
    const server = buildServer(req.input, config);
    return { text: describeLaunch(server), fingerprint: mcpFingerprint(server) };
  }

  async mcpAdd(req: { input: McpInput; fingerprint: string }): Promise<void> {
    await updateConfig((c) => {
      const server = buildServer(req.input, c);
      if (mcpFingerprint(server) !== req.fingerprint) throw changedError();
      return { ...c, mcpServers: [...c.mcpServers, withConsent(server)] };
    }, this.root);
    this.logger.info('desktop.settings.mcpAdded', { name: req.input.name });
  }

  async mcpConsent(req: { id: string; fingerprint: string }): Promise<void> {
    await updateConfig((c) => {
      const server = requireServer(c, req.id);
      if (mcpFingerprint(server) !== req.fingerprint) throw changedError();
      return {
        ...c,
        mcpServers: c.mcpServers.map((s) => (s.id === server.id ? withConsent(s) : s)),
      };
    }, this.root);
  }

  async mcpUpdate(req: { id: string; enabled?: boolean; trust?: McpTrust }): Promise<void> {
    await updateConfig((c) => {
      const server = requireServer(c, req.id);
      return {
        ...c,
        mcpServers: c.mcpServers.map((s) =>
          s.id === server.id
            ? {
                ...s,
                ...(req.enabled !== undefined ? { enabled: req.enabled } : {}),
                ...(req.trust !== undefined ? { trust: req.trust } : {}),
              }
            : s,
        ),
      };
    }, this.root);
  }

  async mcpRemove(id: string): Promise<void> {
    await updateConfig((c) => {
      const server = requireServer(c, id);
      return { ...c, mcpServers: c.mcpServers.filter((s) => s.id !== server.id) };
    }, this.root);
  }

  /** つないでみる（akari mcp tools と同じ）。同意していなければ起動しない。 */
  async mcpCheck(id: string): Promise<McpCheck> {
    const { config } = await loadConfig(this.root);
    const server = requireServer(config, id);
    const { credentials } = await loadCredentials(this.root);
    const hub = await McpHub.connect(config.mcpServers, {
      credentials,
      logger: this.logger,
      cwd: os.homedir(),
      only: [server.name],
    });
    try {
      const status = hub.statuses[0];
      return {
        state: status?.state ?? 'failed',
        ms: status?.ms ?? null,
        tools: (status?.tools ?? []).map((t) => ({
          name: t.name,
          readOnly: t.annotations?.readOnlyHint === true,
        })),
        error: status?.error ?? null,
      };
    } finally {
      await hub.close();
    }
  }

  // ---- Web ----

  async webPreview(input: WebInput): Promise<WebPreview> {
    const { config } = await loadConfig(this.root);
    const next = nextWeb(config, input);
    return { needsConsent: needsWebConsent(config.web, next), text: describeWebEnable(next) };
  }

  async webUpdate(req: { input: WebInput; agreedText: string | null }): Promise<void> {
    await updateConfig((c) => {
      const next = nextWeb(c, req.input);
      if (needsWebConsent(c.web, next)) {
        if (req.agreedText !== describeWebEnable(next).join('\n')) {
          throw new UserFacingError({
            message: '同意した内容と、保存しようとした内容が違います。もう一度確かめてください。',
          });
        }
      }
      return { ...c, web: next };
    }, this.root);
  }

  async webCheck(): Promise<WebCheckRow[]> {
    const { config } = await loadConfig(this.root);
    return diagnoseWeb(config.web, this.root);
  }

  // ---- 記憶 ----

  async memoryUpdate(input: MemoryInput): Promise<void> {
    await updateConfig((c) => {
      if (input.endpointId !== null && !c.endpoints.some((e) => e.id === input.endpointId)) {
        throw new UserFacingError({ message: '選んだ接続先が見つかりません。' });
      }
      return {
        ...c,
        memory: {
          ...c.memory,
          enabled: input.enabled,
          embedding: {
            ...c.memory.embedding,
            source: input.source,
            endpointId: input.endpointId,
            model: input.model,
          },
        },
      };
    }, this.root);
  }

  async builtinStatus(): Promise<BuiltinStatus> {
    const s = await builtinModelStatus(this.root);
    return {
      models: s.models.map((m) => ({
        id: m.id,
        source: m.source,
        installed: m.installed ? { revision: m.installed.revision } : null,
      })),
      helper: s.helper,
    };
  }
}

// ---- 表示用の形 ----

export function mcpView(s: McpServerConfig): McpServerView {
  return {
    id: s.id,
    name: s.name,
    enabled: s.enabled,
    transport: s.transport,
    launch: s.transport === 'stdio' ? [s.command ?? '', ...s.args].join(' ') : (s.url ?? ''),
    cwd: s.cwd,
    envNames: Object.keys(s.env),
    headerNames: Object.keys(s.headers),
    bearerEnv:
      s.auth.type === 'bearer' && s.auth.token.startsWith('env:') ? s.auth.token.slice(4) : null,
    trust: s.trust,
    consent: consentState(s),
  };
}

export function webView(w: WebSettings, keys: Record<string, string>): WebView {
  return {
    enabled: w.enabled,
    consent: w.consent,
    provider: w.search.provider,
    searxngUrl: w.search.url,
    tavilyKey: refStatus(w.search.apiKeyRef, keys),
  };
}

export function memoryView(c: Config): MemoryView {
  const m = c.memory;
  return {
    enabled: m.enabled,
    source: m.embedding.source,
    endpointId: m.embedding.endpointId,
    model: m.embedding.model,
  };
}

function refStatus(ref: string | null, keys: Record<string, string>): KeyStatus {
  if (!ref) return { kind: 'none' };
  if (ref.startsWith('env:')) {
    const varName = ref.slice(4);
    return { kind: 'env', varName, present: !!process.env[varName] };
  }
  return keys[ref] ? { kind: 'saved' } : { kind: 'none' };
}

// ---- 補助 ----

function requireServer(config: Config, id: string): McpServerConfig {
  const s = config.mcpServers.find((x) => x.id === id);
  if (!s) {
    throw new UserFacingError({
      message: 'この MCP サーバは見つかりません（消された可能性があります）。',
    });
  }
  return s;
}

function changedError(): UserFacingError {
  return new UserFacingError({
    message:
      '確かめた後に、起動する内容が変わりました（CLI などで書き換えられた可能性があります）。もう一度確かめてください。',
  });
}

/** 画面の入力から、登録する形を作る（akari mcp add と同じ検査）。 */
function buildServer(input: McpInput, config: Config): McpServerConfig {
  if (config.mcpServers.some((s) => s.name === input.name)) {
    throw new UserFacingError({ message: `MCPサーバ "${input.name}" はもう登録されています。` });
  }
  const parsed = mcpServerSchema.safeParse({
    id: shortId('mcp_'),
    name: input.name,
    transport: input.transport,
    trust: input.trust,
    ...(input.transport === 'stdio'
      ? { command: input.command, args: input.args }
      : {
          url: input.url,
          auth: input.bearerEnv
            ? { type: 'bearer', token: `env:${input.bearerEnv}` }
            : { type: 'none' },
        }),
  });
  if (!parsed.success) {
    throw new UserFacingError({
      message: '登録する内容が正しくありません。',
      detail: describeIssues(parsed.error).join('\n'),
    });
  }
  return parsed.data;
}

function nextWeb(config: Config, input: WebInput): WebSettings {
  const cur = config.web;
  const apiKeyRef =
    input.tavilyKey.mode === 'keep'
      ? cur.search.apiKeyRef
      : input.tavilyKey.mode === 'env'
        ? `env:${input.tavilyKey.varName}`
        : null;
  const web = {
    ...cur,
    enabled: input.enabled,
    consent: input.consent,
    search: { ...cur.search, provider: input.provider, url: input.searxngUrl, apiKeyRef },
  };
  // 設定ファイルと同じ検査を通す（URL の形など）
  const parsed = configSchema.safeParse({ ...config, web });
  if (!parsed.success) {
    throw new UserFacingError({
      message: 'Web の設定に正しくない値があります。',
      detail: describeIssues(parsed.error).join('\n'),
    });
  }
  return parsed.data.web;
}

/** 有効にするとき、または有効なまま送り先・承認の扱いが変わるときは、同意し直してもらう。 */
function needsWebConsent(cur: WebSettings, next: WebSettings): boolean {
  if (!next.enabled) return false;
  if (!cur.enabled) return true;
  return describeWebEnable(cur).join('\n') !== describeWebEnable(next).join('\n');
}

// ---- 画面から来た引数の形の検査（中身の検査は core が行う） ----

function bad(): never {
  throw new Error('引数の形が正しくありません。');
}

function obj(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) bad();
  return v as Record<string, unknown>;
}

function str(v: unknown, max: number): string {
  if (typeof v !== 'string' || v.length > max) bad();
  return v;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function envName(v: unknown): string {
  const name = str(v, 128).trim();
  if (!ENV_NAME.test(name)) {
    throw new UserFacingError({
      message:
        '環境変数の名前は、英字か _ で始まる英数字と _ で書いてください（例: TAVILY_API_KEY）。',
    });
  }
  return name;
}

function trust(v: unknown): McpTrust {
  if (v !== 'ask' && v !== 'readOnly' && v !== 'full') bad();
  return v;
}

export function asMcpInput(raw: unknown): McpInput {
  const r = obj(raw);
  const name = str(r.name, 64).trim();
  if (r.transport === 'stdio') {
    if (!Array.isArray(r.args) || r.args.length > 100) bad();
    return {
      transport: 'stdio',
      name,
      command: str(r.command, 4096).trim(),
      args: r.args.map((a) => str(a, 4096)),
      trust: trust(r.trust),
    };
  }
  if (r.transport === 'http') {
    return {
      transport: 'http',
      name,
      url: str(r.url, 2048).trim(),
      bearerEnv: r.bearerEnv === null || r.bearerEnv === '' ? null : envName(r.bearerEnv),
      trust: trust(r.trust),
    };
  }
  bad();
}

export function asMcpPreviewRequest(raw: unknown): { input: McpInput } | { id: string } {
  const r = obj(raw);
  if (typeof r.id === 'string') return { id: str(r.id, 64) };
  return { input: asMcpInput(r.input) };
}

export function asMcpAdd(raw: unknown): { input: McpInput; fingerprint: string } {
  const r = obj(raw);
  return { input: asMcpInput(r.input), fingerprint: str(r.fingerprint, 128) };
}

export function asMcpConsent(raw: unknown): { id: string; fingerprint: string } {
  const r = obj(raw);
  return { id: str(r.id, 64), fingerprint: str(r.fingerprint, 128) };
}

export function asMcpUpdate(raw: unknown): { id: string; enabled?: boolean; trust?: McpTrust } {
  const r = obj(raw);
  const out: { id: string; enabled?: boolean; trust?: McpTrust } = { id: str(r.id, 64) };
  if (r.enabled !== undefined) {
    if (typeof r.enabled !== 'boolean') bad();
    out.enabled = r.enabled;
  }
  if (r.trust !== undefined) out.trust = trust(r.trust);
  return out;
}

function webKey(raw: unknown): KeyInput {
  const r = obj(raw);
  if (r.mode === 'keep') return { mode: 'keep' };
  if (r.mode === 'none') return { mode: 'none' };
  if (r.mode === 'env') return { mode: 'env', varName: envName(r.varName) };
  // Tavily の鍵をこの画面から保存することはしない（環境変数で渡す。設計どおり）
  bad();
}

export function asWebInput(raw: unknown): WebInput {
  const r = obj(raw);
  if (typeof r.enabled !== 'boolean') bad();
  if (r.consent !== 'perRun' && r.consent !== 'once') bad();
  if (r.provider !== 'searxng' && r.provider !== 'tavily') bad();
  return {
    enabled: r.enabled,
    consent: r.consent,
    provider: r.provider,
    searxngUrl: str(r.searxngUrl, 2048).trim(),
    tavilyKey: webKey(r.tavilyKey),
  };
}

export function asWebUpdate(raw: unknown): { input: WebInput; agreedText: string | null } {
  const r = obj(raw);
  return {
    input: asWebInput(r.input),
    agreedText: r.agreedText === null ? null : str(r.agreedText, 10_000),
  };
}

export function asMemoryInput(raw: unknown): MemoryInput {
  const r = obj(raw);
  if (typeof r.enabled !== 'boolean') bad();
  if (r.source !== 'builtin' && r.source !== 'endpoint') bad();
  const model = r.model === null ? null : str(r.model, 512).trim();
  return {
    enabled: r.enabled,
    source: r.source,
    endpointId: r.endpointId === null ? null : str(r.endpointId, 64),
    model: model === '' ? null : model,
  };
}
