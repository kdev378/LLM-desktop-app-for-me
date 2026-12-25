import fs from 'node:fs/promises';
import {
  addEndpoint,
  collectDiagnostics,
  createProvider,
  defaultConfig,
  endpointKeyRef,
  findEndpoint,
  formatDiagnostics,
  isExternalUrl,
  isLikelyChatModel,
  loadConfig,
  loadCredentials,
  paths,
  removeEndpoint,
  removeKey,
  resolveEndpoint,
  resolveKey,
  setKey,
  tildify,
  updateConfig,
  updateEndpoint,
  withProbeResult,
  type Config,
  type Endpoint,
  type Logger,
  type ResolvedEndpoint,
} from '@akari/core';
import type {
  Appearance,
  EndpointInput,
  EndpointUpdate,
  EndpointView,
  ExportResult,
  KeyInput,
  KeyStatus,
  ModelListRequest,
  ModelOption,
  ProbeRequest,
  ProbeResult,
  SettingsView,
  UiError,
  LogLevelSetting,
} from '../shared/api.js';
import { UserFacingError, toUiError } from './chat.js';
import { mcpView, memoryView, webView } from './settings-tools.js';

/**
 * 設定画面の中身（docs/spec/11-roadmap.md「P7c の設計」）。設定ファイルは CLI と共通。
 *
 * - 鍵は画面から受け取るだけで、画面へは返さない。返すのは「保存済み / 環境変数 X / なし」だけ
 * - 変えるたびに保存し、保存の直前に毎回ファイルを読み直す（core の updateConfig）。
 *   CLI が同時に書いた内容を、画面の古い写しで消さないため
 * - 値の検査は core（設定ファイルと同じ zod の形）で行う。画面の検査は当てにしない
 */

export type SettingsServiceOptions = {
  root: string;
  logger: Logger;
  version: string;
  /** 接続先が変わったとき（モデルの覚えを捨てるため）。 */
  onEndpointChanged?: (id: string) => void;
  /** 見た目が変わったとき（窓の枠の色を合わせるため）。 */
  onAppearanceChanged?: (ui: Appearance) => void;
};

/** 鍵の値の上限。これより長いものは鍵として扱わない。 */
const MAX_KEY_LENGTH = 8192;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export class SettingsService {
  private readonly root: string;
  private readonly logger: Logger;
  private readonly version: string;
  private readonly onEndpointChanged: (id: string) => void;
  private readonly onAppearanceChanged: (ui: Appearance) => void;

  constructor(opts: SettingsServiceOptions) {
    this.root = opts.root;
    this.logger = opts.logger;
    this.version = opts.version;
    this.onEndpointChanged = opts.onEndpointChanged ?? (() => {});
    this.onAppearanceChanged = opts.onAppearanceChanged ?? (() => {});
  }

  async view(): Promise<SettingsView> {
    const loaded = await loadConfig(this.root);
    let keys: Record<string, string> = {};
    let credentialsWarning: string | null = null;
    try {
      const creds = await loadCredentials(this.root);
      keys = creds.credentials.keys;
      credentialsWarning = creds.permissionWarning;
    } catch (err) {
      credentialsWarning = toUiError(err).message;
    }
    let readOnly: UiError | null = null;
    if (loaded.readOnly) {
      readOnly = {
        message:
          '新しいバージョンのAkariで作られた設定のため、ここでは変更できません（見るだけです）。',
        hint: 'Akari を更新するか、config.json を退避してください。',
      };
    } else if (loaded.usedDefaults) {
      readOnly = {
        message:
          '設定ファイルに不正な項目があるため、上書きしないよう変更を止めています（いまは既定の設定で動いています）。',
        hint: 'config.json の問題の項目を直してください。',
        detail: loaded.problems.map((p) => p.detail ?? p.message).join('\n'),
      };
    }
    const { config } = loaded;
    return {
      endpoints: config.endpoints.map((e) => endpointView(e, config, keys)),
      mcp: config.mcpServers.map(mcpView),
      web: webView(config.web, keys),
      memory: memoryView(config),
      ui: { theme: config.ui.theme, density: config.ui.density, fontScale: config.ui.fontScale },
      readOnly,
      configPath: tildify(paths.config(this.root)),
      credentialsPath: tildify(paths.credentials(this.root)),
      credentialsWarning,
      logLevel: config.logging.level,
    };
  }

  async addEndpoint(input: EndpointInput): Promise<SettingsView> {
    let addedId = '';
    await this.update(async (config) => {
      const { config: next, endpoint } = addEndpoint(config, {
        name: input.name,
        baseUrl: input.baseUrl,
        defaultModel: input.defaultModel,
        timeoutMs: input.timeoutSec * 1000,
      });
      addedId = endpoint.id;
      const apiKeyRef = await this.applyKey(next, endpoint, input.key);
      return updateEndpoint(next, endpoint.id, {
        apiKeyRef,
        capabilities: { ...endpoint.capabilities, vision: input.vision },
      });
    });
    this.logger.info('desktop.settings.endpointAdded', { id: addedId });
    return this.view();
  }

  async updateEndpoint(req: EndpointUpdate): Promise<SettingsView> {
    const { id, input } = req;
    let oldRef: string | null = null;
    const config = await this.update(async (c) => {
      const target = c.endpoints.find((e) => e.id === id);
      if (!target)
        throw new UserFacingError({
          message: 'この接続先は見つかりません（消された可能性があります）。',
        });
      if (c.endpoints.some((e) => e.name === input.name.trim() && e.id !== id)) {
        throw new UserFacingError({
          message: `同じ名前の接続先 "${input.name.trim()}" が既にあります。`,
        });
      }
      oldRef = target.apiKeyRef;
      // 形の検査は、足すときと同じ道（core の addEndpoint）を通す
      const checked = addEndpoint(defaultConfig(), {
        name: input.name,
        baseUrl: input.baseUrl,
        defaultModel: input.defaultModel,
        timeoutMs: input.timeoutSec * 1000,
      }).endpoint;
      const apiKeyRef = await this.applyKey(c, target, input.key);
      // ID と判定結果（capabilities）は残す。待ち時間を変えただけで測り直させない
      return updateEndpoint(c, id, {
        name: checked.name,
        baseUrl: checked.baseUrl,
        defaultModel: checked.defaultModel,
        timeoutMs: checked.timeoutMs,
        apiKeyRef,
        // 判定結果は残し、画像を読めるかだけ利用者の選んだものにする
        capabilities: { ...target.capabilities, vision: input.vision },
      });
    });
    await this.forgetUnusedKey(oldRef, config);
    this.onEndpointChanged(id);
    return this.view();
  }

  async removeEndpoint(id: string): Promise<SettingsView> {
    let oldRef: string | null = null;
    const config = await this.update((c) => {
      const target = c.endpoints.find((e) => e.id === id);
      if (!target)
        throw new UserFacingError({
          message: 'この接続先は見つかりません（消された可能性があります）。',
        });
      oldRef = target.apiKeyRef;
      return removeEndpoint(c, id);
    });
    await this.forgetUnusedKey(oldRef, config);
    this.onEndpointChanged(id);
    return this.view();
  }

  async useEndpoint(id: string): Promise<SettingsView> {
    await this.update((c) => {
      if (!c.endpoints.some((e) => e.id === id)) {
        throw new UserFacingError({
          message: 'この接続先は見つかりません（消された可能性があります）。',
        });
      }
      return { ...c, activeEndpointId: id };
    });
    return this.view();
  }

  /** 保存する前の URL と鍵で、/models を取る。 */
  async listModels(req: ModelListRequest): Promise<ModelOption[]> {
    const { config } = await loadConfig(this.root);
    const existing = req.endpointId ? findEndpoint(config, req.endpointId) : null;
    const draft = addEndpoint(defaultConfig(), {
      name: 'draft',
      baseUrl: req.baseUrl,
      ...(existing ? { timeoutMs: existing.timeoutMs } : {}),
    }).endpoint;
    // 「今の鍵のまま」で別のサーバの一覧を取るときは、鍵を付けない。
    // 保存済みの鍵を、画面から指定された見知らぬ URL へ送らないため
    const sameServer = existing !== null && origin(existing.baseUrl) === origin(draft.baseUrl);
    const apiKey =
      req.key.mode === 'keep' && !sameServer ? null : await this.keyForDraft(req.key, existing);
    const resolved: ResolvedEndpoint = {
      ...draft,
      id: existing?.id ?? draft.id,
      name: existing?.name ?? '新しい接続先',
      headers: existing?.headers ?? {},
      apiKey,
      isExternal: isExternalUrl(draft.baseUrl),
    };
    const models = await createProvider(resolved, { logger: this.logger }).listModels();
    return models.map((m) => ({
      id: m.id,
      contextTokens: m.contextTokens ?? null,
      chatLikely: isLikelyChatModel(m.id),
    }));
  }

  /** 機能判定（`akari config endpoints probe` と同じ）。届いたときだけ保存する。 */
  async probe(req: ProbeRequest): Promise<ProbeResult> {
    const { config } = await loadConfig(this.root);
    const target = findEndpoint(config, req.id);
    if (!target || target.id !== req.id) {
      throw new UserFacingError({
        message: 'この接続先は見つかりません（消された可能性があります）。',
      });
    }
    const resolved = await resolveEndpoint(config, target.id, this.root);
    const model = req.model ?? target.defaultModel ?? undefined;
    const result = await createProvider(resolved, { logger: this.logger }).probe(model);
    let saved = false;
    if (result.reachable) {
      await this.update((c) => withProbeResult(c, target.id, result));
      saved = true;
      this.onEndpointChanged(target.id);
    }
    return {
      probe: {
        reachable: result.reachable,
        testedModel: result.testedModel,
        tools: result.tools,
        usageReported: result.usageReported,
        contextTokens: result.contextTokens,
        notes: result.notes,
        error: result.error
          ? {
              message: result.error.message,
              ...(result.error.bodyExcerpt ? { detail: result.error.bodyExcerpt } : {}),
            }
          : null,
        saved,
      },
      settings: await this.view(),
    };
  }

  async setAppearance(patch: Partial<Appearance>): Promise<SettingsView> {
    const next = await this.update((c) => ({ ...c, ui: { ...c.ui, ...patch } }));
    this.onAppearanceChanged({
      theme: next.ui.theme,
      density: next.ui.density,
      fontScale: next.ui.fontScale,
    });
    return this.view();
  }

  /**
   * ログの水準を変える（09-security.md「ログ」）。設定ファイルに残し、動いているロガーにもすぐ効かせる。
   * CLI も同じ設定を読む。
   */
  async setLogLevel(level: LogLevelSetting): Promise<SettingsView> {
    const before = this.logger.getLevel();
    await this.update((c) => ({ ...c, logging: { ...c.logging, level } }));
    this.logger.setLevel(level);
    this.logger.info('desktop.settings.logLevel', { from: before, to: level });
    return this.view();
  }

  /**
   * 診断を書き出す（`akari doctor --export` と同じ中身。鍵と会話の本文は入らない）。
   * 保存先は呼び出し側が選ぶ。
   */
  async exportDiagnostics(target: string, desktop: Record<string, string>): Promise<ExportResult> {
    const bundle = await collectDiagnostics({
      root: this.root,
      version: this.version,
      logger: this.logger,
      probe: true,
    });
    const extra = [
      '',
      '## デスクトップ',
      '',
      ...Object.entries(desktop).map(([k, v]) => `${k}: ${v}`),
      '',
    ].join('\n');
    await fs.writeFile(target, formatDiagnostics(bundle) + extra, 'utf8');
    this.logger.info('desktop.settings.diagnosticsExported', {});
    return {
      path: target,
      includes: [
        'バージョンと実行環境',
        '接続先の URL と判定結果',
        '設定の要約',
        '保存データの件数',
        '直近のログ',
      ],
      excludes: ['API キー', '会話の本文', 'ファイルの中身（ホームのパスは ~ に置き換え）'],
    };
  }

  // ---- 補助 ----

  private async update(mutate: (c: Config) => Config | Promise<Config>): Promise<Config> {
    return updateConfig(mutate, this.root);
  }

  /**
   * 鍵の入れ方に従って credentials.json を書き、接続先に入れる参照を返す。
   * 鍵の保存名が別の接続先と重なるときは、ID から名前を作る（ほかの接続先の鍵を上書きしない）。
   */
  private async applyKey(
    config: Config,
    endpoint: Endpoint,
    key: KeyInput,
  ): Promise<string | null> {
    switch (key.mode) {
      case 'keep':
        return endpoint.apiKeyRef;
      case 'none':
        return null;
      case 'env':
        return `env:${key.varName}`;
      case 'save': {
        const own =
          endpoint.apiKeyRef && !endpoint.apiKeyRef.startsWith('env:') ? endpoint.apiKeyRef : null;
        const usedByOthers = (ref: string) =>
          config.endpoints.some((e) => e.id !== endpoint.id && e.apiKeyRef === ref);
        let ref = own ?? endpointKeyRef(endpoint.name);
        if (usedByOthers(ref)) ref = endpointKeyRef(endpoint.id);
        await setKey(ref, key.value, this.root);
        return ref;
      }
    }
  }

  /** どの接続先も使わなくなった、保存済みの鍵を消す（平文の鍵を残さない）。 */
  private async forgetUnusedKey(ref: string | null, config: Config): Promise<void> {
    if (!ref || ref.startsWith('env:')) return;
    if (config.endpoints.some((e) => e.apiKeyRef === ref)) return;
    try {
      await removeKey(ref, this.root);
    } catch (err) {
      this.logger.warn('desktop.settings.keyRemoveFailed', { message: toUiError(err).message });
    }
  }

  private async keyForDraft(key: KeyInput, existing: Endpoint | null): Promise<string | null> {
    switch (key.mode) {
      case 'none':
        return null;
      case 'save':
        return key.value;
      case 'env': {
        const v = process.env[key.varName];
        if (!v) {
          throw new UserFacingError({
            message: `環境変数 ${key.varName} に値がありません。`,
            hint: 'Akari を起動する前に、その環境変数を設定してください。',
          });
        }
        return v;
      }
      case 'keep': {
        if (!existing) return null;
        const { credentials } = await loadCredentials(this.root);
        const r = resolveKey(existing.apiKeyRef, credentials);
        if (r.kind === 'missing-env') {
          throw new UserFacingError({ message: `環境変数 ${r.varName} に値がありません。` });
        }
        return r.kind === 'value' ? r.value : null;
      }
    }
  }
}

function endpointView(e: Endpoint, config: Config, keys: Record<string, string>): EndpointView {
  return {
    id: e.id,
    name: e.name,
    baseUrl: e.baseUrl,
    external: isExternalUrl(e.baseUrl),
    defaultModel: e.defaultModel,
    timeoutSec: Math.round(e.timeoutMs / 1000),
    key: keyStatus(e.apiKeyRef, keys),
    active: config.activeEndpointId === e.id,
    probedModel: e.capabilities.probedModel,
    probedAt: e.capabilities.probedAt,
    vision: e.capabilities.vision,
    models: Object.entries(e.capabilities.byModel)
      .map(([model, m]) => ({
        model,
        tools: m.tools,
        usageReported: m.usageReported,
        contextTokens: m.contextTokens,
        probedAt: m.probedAt,
      }))
      .sort((a, b) => b.probedAt.localeCompare(a.probedAt)),
  };
}

function origin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function keyStatus(ref: string | null, keys: Record<string, string>): KeyStatus {
  if (!ref) return { kind: 'none' };
  if (ref.startsWith('env:')) {
    const varName = ref.slice(4);
    return { kind: 'env', varName, present: !!process.env[varName] };
  }
  return keys[ref] ? { kind: 'saved' } : { kind: 'none' };
}

// ---- 画面から来た引数の形の検査（中身の検査は core が行う） ----

function bad(): never {
  throw new Error('引数の形が正しくありません。');
}

function str(v: unknown, max: number): string {
  if (typeof v !== 'string' || v.length > max) bad();
  return v;
}

function obj(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) bad();
  return v as Record<string, unknown>;
}

export function asKeyInput(raw: unknown, allowKeep: boolean): KeyInput {
  const r = obj(raw);
  switch (r.mode) {
    case 'keep':
      if (!allowKeep) bad();
      return { mode: 'keep' };
    case 'none':
      return { mode: 'none' };
    case 'save': {
      const value = str(r.value, MAX_KEY_LENGTH).trim();
      if (value === '') throw new UserFacingError({ message: '鍵が空です。' });
      if (/[\u0000-\u001f\u007f]/.test(value)) {
        throw new UserFacingError({ message: '鍵に改行や制御文字が入っています。' });
      }
      return { mode: 'save', value };
    }
    case 'env': {
      const varName = str(r.varName, 128).trim();
      if (!ENV_NAME.test(varName)) {
        throw new UserFacingError({
          message:
            '環境変数の名前は、英字か _ で始まる英数字と _ で書いてください（例: OPENAI_API_KEY）。',
        });
      }
      return { mode: 'env', varName };
    }
    default:
      bad();
  }
}

export function asEndpointInput(raw: unknown, allowKeep: boolean): EndpointInput {
  const r = obj(raw);
  const model = r.defaultModel === null ? null : str(r.defaultModel, 512).trim();
  const timeoutSec = r.timeoutSec;
  if (
    typeof timeoutSec !== 'number' ||
    !Number.isInteger(timeoutSec) ||
    timeoutSec < 1 ||
    timeoutSec > 3600
  ) {
    throw new UserFacingError({
      message: '最初の応答までの待ち上限は、1〜3600 秒の整数で入れてください。',
    });
  }
  return {
    name: str(r.name, 100).trim(),
    baseUrl: str(r.baseUrl, 2048).trim(),
    defaultModel: model === '' ? null : model,
    timeoutSec,
    key: asKeyInput(r.key, allowKeep),
    // 古い画面から来たら「分からない」（P7e より前の形）
    vision: r.vision === 'yes' || r.vision === 'no' ? r.vision : 'auto',
  };
}

export function asModelListRequest(raw: unknown): ModelListRequest {
  const r = obj(raw);
  const endpointId = r.endpointId === null ? null : str(r.endpointId, 64);
  return {
    baseUrl: str(r.baseUrl, 2048).trim(),
    key: asKeyInput(r.key, endpointId !== null),
    endpointId,
  };
}

export function asProbeRequest(raw: unknown): ProbeRequest {
  const r = obj(raw);
  return { id: str(r.id, 64), model: r.model === null ? null : str(r.model, 512) };
}

export function asAppearance(raw: unknown): Partial<Appearance> {
  const r = obj(raw);
  const out: Partial<Appearance> = {};
  if (r.theme !== undefined) {
    if (r.theme !== 'light' && r.theme !== 'dark' && r.theme !== 'system') bad();
    out.theme = r.theme;
  }
  if (r.density !== undefined) {
    if (r.density !== 'comfortable' && r.density !== 'compact') bad();
    out.density = r.density;
  }
  if (r.fontScale !== undefined) {
    if (typeof r.fontScale !== 'number' || !Number.isFinite(r.fontScale)) bad();
    out.fontScale = r.fontScale; // 範囲（0.8〜2）は core の設定の検査で見る
  }
  return out;
}
