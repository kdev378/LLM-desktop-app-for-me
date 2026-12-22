import { useState, type FormEvent } from 'react';
import type {
  VisionSetting,
  EndpointInput,
  EndpointView,
  KeyInput,
  KeyStatus,
  ModelOption,
  ProbeView,
  SettingsView,
  UiError,
} from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';

/**
 * 設定画面の「接続先」（docs/spec/11-roadmap.md「P7c の設計」）。
 * 一覧・追加・編集・削除（確認あり）・使うものの切り替え・機能判定。
 * 追加と編集は、URL・鍵・モデルがそろって初めて意味を持つので、「追加する」「保存する」で保存する。
 * 「使う」はその場で保存する。
 */

type Props = {
  settings: SettingsView;
  onChanged: (view: SettingsView) => void;
};

export function EndpointSettings({ settings, onChanged }: Props) {
  // 開いているフォーム。'new' は追加、それ以外は編集する接続先の ID
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  const locked = settings.readOnly !== null;

  const run = async (
    call: () => Promise<{ ok: true; value: SettingsView } | { ok: false; error: UiError }>,
  ) => {
    setError(null);
    const r = await call();
    if (r.ok) onChanged(r.value);
    else setError(r.error);
    return r.ok;
  };

  return (
    <section aria-labelledby="settings-endpoints">
      <h2 id="settings-endpoints" className="settings-h2">
        接続先
      </h2>
      <p className="settings-lead">
        会話に使う LLM のサーバ（OpenAI 互換の API）。いくつでも登録でき、使うものを1つ選びます。
      </p>
      {error ? <Banner kind="error" error={error} /> : null}
      {settings.endpoints.length === 0 && editing !== 'new' ? (
        <p className="settings-empty">まだ登録されていません。</p>
      ) : null}
      <ul className="eplist">
        {settings.endpoints.map((ep) =>
          editing === ep.id ? (
            <li key={ep.id} className="epcard">
              <EndpointForm
                endpoint={ep}
                settings={settings}
                onCancel={() => setEditing(null)}
                onSaved={(view) => {
                  setEditing(null);
                  onChanged(view);
                }}
              />
            </li>
          ) : (
            <EndpointRow
              key={ep.id}
              endpoint={ep}
              locked={locked}
              onUse={() => void run(() => akari.useEndpoint(ep.id))}
              onEdit={() => setEditing(ep.id)}
              onRemove={() => run(() => akari.removeEndpoint(ep.id))}
              onProbed={onChanged}
            />
          ),
        )}
      </ul>
      {editing === 'new' ? (
        <div className="epcard">
          <EndpointForm
            endpoint={null}
            settings={settings}
            onCancel={() => setEditing(null)}
            onSaved={(view) => {
              setEditing(null);
              onChanged(view);
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={locked || editing !== null}
          onClick={() => setEditing('new')}
        >
          接続先を追加
        </button>
      )}
    </section>
  );
}

function EndpointRow(props: {
  endpoint: EndpointView;
  locked: boolean;
  onUse: () => void;
  onEdit: () => void;
  onRemove: () => Promise<boolean>;
  onProbed: (view: SettingsView) => void;
}) {
  const ep = props.endpoint;
  const [confirming, setConfirming] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeView | null>(null);
  const [probeError, setProbeError] = useState<UiError | null>(null);
  const latest = ep.models.find((m) => m.model === ep.probedModel) ?? ep.models[0] ?? null;

  const runProbe = async () => {
    setProbing(true);
    setProbe(null);
    setProbeError(null);
    const r = await akari.probeEndpoint({ id: ep.id, model: null });
    setProbing(false);
    if (r.ok) {
      setProbe(r.value.probe);
      props.onProbed(r.value.settings);
    } else setProbeError(r.error);
  };

  return (
    <li className={`epcard ${ep.active ? 'epcard-active' : ''}`} aria-label={`接続先 ${ep.name}`}>
      <div className="epcard-head">
        <span className="epcard-name">{ep.name}</span>
        {ep.active ? <span className="badge-active">使用中</span> : null}
        {ep.external ? <span className="badge-external">外部</span> : null}
      </div>
      <dl className="epcard-facts">
        <dt>URL</dt>
        <dd className="mono">{ep.baseUrl}</dd>
        <dt>既定のモデル</dt>
        <dd>{ep.defaultModel ?? '（自動で選ぶ）'}</dd>
        <dt>鍵</dt>
        <dd>
          <KeyStatusText status={ep.key} />
        </dd>
        <dt>機能判定</dt>
        <dd>
          {latest ? (
            <>
              {latest.model}: 道具 {TOOLS_LABEL[latest.tools]} / 文脈長{' '}
              {latest.contextTokens !== null
                ? `${latest.contextTokens.toLocaleString()} トークン`
                : '不明'}{' '}
              / トークン数の報告 {latest.usageReported ? 'あり' : 'なし'}
              {ep.models.length > 1 ? `（ほか ${ep.models.length - 1} モデル判定済み）` : ''}
            </>
          ) : (
            'まだ判定していません'
          )}
        </dd>
      </dl>
      {confirming ? (
        <div className="confirm" role="group" aria-label="削除の確認">
          <p>
            「{ep.name}」を削除しますか？
            {ep.key.kind === 'saved' ? 'この PC に保存した鍵も消えます。' : ''}
            会話は消えません。
          </p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-danger btn-small"
              onClick={() => {
                void props.onRemove().then(() => setConfirming(false));
              }}
            >
              削除する
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => setConfirming(false)}
            >
              やめる
            </button>
          </div>
        </div>
      ) : (
        <div className="row-actions">
          {!ep.active ? (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={props.locked}
              onClick={props.onUse}
            >
              これを使う
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={props.locked || probing}
            onClick={() => void runProbe()}
          >
            {probing ? '判定しています…' : '判定する'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={props.locked}
            onClick={props.onEdit}
          >
            編集
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={props.locked}
            onClick={() => setConfirming(true)}
          >
            削除
          </button>
        </div>
      )}
      <div aria-live="polite">
        {probing ? (
          <p className="settings-hint">
            道具の呼び出し・トークン数の報告・文脈長を調べています。モデルの読み込みで数分かかることがあります。
          </p>
        ) : null}
        {probeError ? <Banner kind="error" error={probeError} /> : null}
        {probe ? <ProbeReport probe={probe} /> : null}
      </div>
    </li>
  );
}

const TOOLS_LABEL: Record<'native' | 'prompted' | 'none', string> = {
  native: '使える（関数呼び出し）',
  prompted: '本文の書式で使える',
  none: '使えない',
};

function ProbeReport({ probe }: { probe: ProbeView }) {
  return (
    <div className={`probe ${probe.reachable ? 'probe-ok' : 'probe-ng'}`}>
      <p className="probe-title">
        {probe.reachable
          ? `判定しました${probe.testedModel ? `（${probe.testedModel}）` : ''}。${probe.saved ? '結果を保存しました。' : ''}`
          : '接続先に届きませんでした。結果は保存していません。'}
      </p>
      {probe.reachable && probe.testedModel ? (
        <ul className="probe-facts">
          <li>道具: {TOOLS_LABEL[probe.tools]}</li>
          <li>トークン数の報告: {probe.usageReported ? 'あり' : 'なし'}</li>
          <li>
            文脈長:{' '}
            {probe.contextTokens !== null
              ? `${probe.contextTokens.toLocaleString()} トークン`
              : 'サーバが返さないため不明'}
          </li>
        </ul>
      ) : null}
      {probe.error ? <Banner kind="error" error={probe.error} /> : null}
      <details>
        <summary>判定の過程</summary>
        <ul className="probe-notes">
          {probe.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function KeyStatusText({ status }: { status: KeyStatus }) {
  if (status.kind === 'none') return <>なし</>;
  if (status.kind === 'saved') return <>この PC に保存済み</>;
  return (
    <>
      環境変数 <span className="mono">{status.varName}</span>
      {status.present ? '' : <span className="warn-text">（いま値がありません）</span>}
    </>
  );
}

type KeyMode = KeyInput['mode'];

function EndpointForm(props: {
  endpoint: EndpointView | null;
  settings: SettingsView;
  onCancel: () => void;
  onSaved: (view: SettingsView) => void;
}) {
  const ep = props.endpoint;
  const [name, setName] = useState(ep?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(ep?.baseUrl ?? '');
  const [model, setModel] = useState(ep?.defaultModel ?? '');
  const [timeoutSec, setTimeoutSec] = useState(String(ep?.timeoutSec ?? 300));
  const [vision, setVision] = useState<VisionSetting>(ep?.vision ?? 'auto');
  const [keyMode, setKeyMode] = useState<KeyMode>(ep ? 'keep' : 'none');
  const [keyValue, setKeyValue] = useState('');
  const [keyEnv, setKeyEnv] = useState(ep?.key.kind === 'env' ? ep.key.varName : '');
  const [models, setModels] = useState<ModelOption[] | null>(null);
  const [modelsFor, setModelsFor] = useState('');
  const [modelsError, setModelsError] = useState<UiError | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  const idBase = ep ? `ep-${ep.id}` : 'ep-new';

  const keyInput = (): KeyInput =>
    keyMode === 'save'
      ? { mode: 'save', value: keyValue }
      : keyMode === 'env'
        ? { mode: 'env', varName: keyEnv }
        : { mode: keyMode };

  const external = looksExternal(baseUrl);

  const fetchModels = async () => {
    const url = baseUrl.trim();
    if (url === '') return;
    setLoadingModels(true);
    setModelsError(null);
    // 鍵をまだ入れていないなら、鍵なし（編集なら今の鍵）で取る
    const pending =
      (keyMode === 'save' && keyValue.trim() === '') || (keyMode === 'env' && keyEnv.trim() === '');
    const key: KeyInput = pending ? { mode: ep ? 'keep' : 'none' } : keyInput();
    const r = await akari.listModels({ baseUrl: url, key, endpointId: ep?.id ?? null });
    setLoadingModels(false);
    setModelsFor(url);
    if (r.ok) {
      setModels(r.value);
      // 未選択なら、会話に使えそうな先頭を選んでおく（選び直せる）
      if (model === '' && !ep) {
        const first = r.value.find((m) => m.chatLikely) ?? r.value[0];
        if (first) setModel(first.id);
      }
    } else {
      setModels(null);
      setModelsError(r.error);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const seconds = Number(timeoutSec);
    const input: EndpointInput = {
      name,
      baseUrl,
      defaultModel: model.trim() === '' ? null : model.trim(),
      timeoutSec: Number.isInteger(seconds) ? seconds : -1,
      key: keyInput(),
      vision,
    };
    setSaving(true);
    setError(null);
    const r = ep
      ? await akari.updateEndpoint({ id: ep.id, input })
      : await akari.addEndpoint(input);
    setSaving(false);
    if (r.ok) props.onSaved(r.value);
    else setError(r.error);
  };

  const modelChoices =
    models && model !== '' && !models.some((m) => m.id === model)
      ? [{ id: model, contextTokens: null, chatLikely: true }, ...models]
      : models;

  return (
    <form
      className="epform"
      onSubmit={(e) => void submit(e)}
      aria-label={ep ? `${ep.name} を編集` : '接続先を追加'}
    >
      <h3 className="settings-h3">{ep ? `「${ep.name}」を編集` : '接続先を追加'}</h3>
      <div className="field">
        <label htmlFor={`${idBase}-name`}>名前</label>
        <input
          id={`${idBase}-name`}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="例: ローカル（LM Studio）"
          required
          maxLength={100}
        />
      </div>
      <div className="field">
        <label htmlFor={`${idBase}-url`}>ベースURL</label>
        <div className="field-row">
          <input
            id={`${idBase}-url`}
            className="mono"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            onBlur={() => {
              if (baseUrl.trim() !== '' && baseUrl.trim() !== modelsFor) void fetchModels();
            }}
            placeholder="http://localhost:1234/v1"
            required
            maxLength={2048}
            spellCheck={false}
          />
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={loadingModels || baseUrl.trim() === ''}
            onClick={() => void fetchModels()}
          >
            {loadingModels ? '取得しています…' : 'モデル一覧を取る'}
          </button>
        </div>
        <p className="settings-hint">
          Ollama は http://localhost:11434/v1、LM Studio は http://localhost:1234/v1 が既定です。
        </p>
        {external ? (
          <p className="warn-text">
            この接続先はインターネット上にあります。会話の内容が、この URL のサーバへ送られます。
          </p>
        ) : null}
      </div>

      <fieldset className="field">
        <legend>鍵（API キー）</legend>
        <div className="radios">
          {ep ? (
            <label>
              <input
                type="radio"
                name={`${idBase}-key`}
                checked={keyMode === 'keep'}
                onChange={() => setKeyMode('keep')}
              />
              今のまま（
              <KeyStatusText status={ep.key} />）
            </label>
          ) : null}
          <label>
            <input
              type="radio"
              name={`${idBase}-key`}
              checked={keyMode === 'none'}
              onChange={() => setKeyMode('none')}
            />
            使わない
          </label>
          <label>
            <input
              type="radio"
              name={`${idBase}-key`}
              checked={keyMode === 'save'}
              onChange={() => setKeyMode('save')}
            />
            この PC に保存する
          </label>
          <label>
            <input
              type="radio"
              name={`${idBase}-key`}
              checked={keyMode === 'env'}
              onChange={() => setKeyMode('env')}
            />
            環境変数から読む
          </label>
        </div>
        {keyMode === 'save' ? (
          <>
            <input
              aria-label="鍵"
              type="password"
              className="mono"
              value={keyValue}
              onChange={(e) => setKeyValue(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              required
            />
            <p className="warn-text">
              鍵は {props.settings.credentialsPath} に<strong>平文で</strong>
              保存されます。ファイルの権限で守るだけで、暗号化ではありません。外部の有料 API
              の鍵は「環境変数から読む」のほうが安全です。
            </p>
          </>
        ) : null}
        {keyMode === 'env' ? (
          <>
            <input
              aria-label="環境変数の名前"
              className="mono"
              value={keyEnv}
              onChange={(e) => setKeyEnv(e.target.value)}
              placeholder="OPENAI_API_KEY"
              spellCheck={false}
              required
            />
            <p className="settings-hint">
              Akari を起動したときの環境変数から読みます。ファイルには保存されません。
            </p>
          </>
        ) : null}
      </fieldset>

      <div className="field">
        <label htmlFor={`${idBase}-model`}>既定のモデル</label>
        {modelChoices ? (
          <select id={`${idBase}-model`} value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="">（自動で選ぶ）</option>
            {modelChoices.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
                {m.contextTokens !== null ? `（文脈長 ${m.contextTokens.toLocaleString()}）` : ''}
                {m.chatLikely ? '' : '（埋め込み等の専用モデル？）'}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={`${idBase}-model`}
            className="mono"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="空なら自動で選ぶ"
            spellCheck={false}
          />
        )}
        <div aria-live="polite">
          {models ? (
            <p className="settings-hint">サーバのモデル {models.length} 件から選べます。</p>
          ) : null}
          {modelsError ? <Banner kind="error" error={modelsError} /> : null}
        </div>
      </div>

      <div className="field">
        <label htmlFor={`${idBase}-vision`}>画像を読めるか</label>
        <select
          id={`${idBase}-vision`}
          value={vision}
          onChange={(e) => setVision(e.target.value as VisionSetting)}
        >
          <option value="auto">分からない</option>
          <option value="yes">読める</option>
          <option value="no">読めない</option>
        </select>
        <p className="settings-hint">
          「読める」にすると、会話に画像を付けられます。読めないモデルに画像を送っても、適当に答えることがあるため、自動では調べません。
        </p>
      </div>

      <details className="field">
        <summary>詳しい設定</summary>
        <label htmlFor={`${idBase}-timeout`}>最初の応答までの待ち上限（秒）</label>
        <input
          id={`${idBase}-timeout`}
          type="number"
          min={1}
          max={3600}
          step={1}
          value={timeoutSec}
          onChange={(e) => setTimeoutSec(e.target.value)}
        />
        <p className="settings-hint">
          ローカルのサーバは、モデルの読み込みで最初の文字まで数分かかることがあります。
        </p>
      </details>

      {error ? <Banner kind="error" error={error} /> : null}
      <div className="row-actions">
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? '保存しています…' : ep ? '保存する' : '追加する'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={props.onCancel}>
          やめる
        </button>
      </div>
    </form>
  );
}

/** 画面での目安。正しい判定はメイン（core の isExternalUrl）が行う。 */
function looksExternal(url: string): boolean {
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return (
      !['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(host) &&
      !host.endsWith('.local')
    );
  } catch {
    return false;
  }
}
