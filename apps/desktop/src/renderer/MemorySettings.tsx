import { useEffect, useState, type FormEvent } from 'react';
import type { BuiltinStatus, MemoryInput, ModelOption, UiError } from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';
import { Segmented, ToolsNote, type SectionProps } from './settings-parts';

/**
 * 設定画面の「記憶」（docs/spec/14-memory.md「設定」）。
 * 使う / 使わない、埋め込みを内蔵か接続先か。内蔵のモデルの様子は読むだけ。
 * 索引を作るのは CLI のまま（P5 の優先度を下げているため）。
 */

export function MemorySettings({ settings, onChanged }: SectionProps) {
  const m = settings.memory;
  const locked = settings.readOnly !== null;
  const [source, setSource] = useState(m.source);
  const [endpointId, setEndpointId] = useState<string | null>(m.endpointId);
  const [model, setModel] = useState(m.model ?? '');
  const [models, setModels] = useState<ModelOption[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  const [saved, setSaved] = useState(false);
  const [builtin, setBuiltin] = useState<BuiltinStatus | null>(null);

  useEffect(() => {
    void akari.builtinStatus().then((r) => {
      if (r.ok) setBuiltin(r.value);
    });
  }, []);

  const active = settings.endpoints.find((e) => e.active) ?? null;
  const target =
    endpointId === null ? active : (settings.endpoints.find((e) => e.id === endpointId) ?? null);

  const update = async (input: MemoryInput) => {
    setError(null);
    setSaved(false);
    const r = await akari.memoryUpdate(input);
    if (r.ok) {
      onChanged(r.value);
      return true;
    }
    setError(r.error);
    return false;
  };

  const fetchModels = async () => {
    if (!target) return;
    setLoading(true);
    setError(null);
    const r = await akari.listModels({
      baseUrl: target.baseUrl,
      key: { mode: 'keep' },
      endpointId: target.id,
    });
    setLoading(false);
    if (r.ok) setModels(r.value);
    else setError(r.error);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await update({
      enabled: m.enabled,
      source,
      endpointId: source === 'endpoint' ? endpointId : m.endpointId,
      model: source === 'endpoint' ? (model.trim() === '' ? null : model.trim()) : m.model,
    });
    if (ok) setSaved(true);
  };

  // 埋め込み用に見えるもの（会話用ではないもの）を先に並べる
  const choices = models
    ? [...models].sort((a, b) => Number(a.chatLikely) - Number(b.chatLikely))
    : null;

  return (
    <section aria-labelledby="settings-memory">
      <h2 id="settings-memory" className="settings-h2">
        記憶
      </h2>
      <p className="settings-lead">
        作業フォルダの索引から、意味の近いところを探す道具（memory_search）をエージェントに渡します。
      </p>
      <ToolsNote />
      {error ? <Banner kind="error" error={error} /> : null}
      <Segmented
        legend="索引を使うか"
        name="memory-enabled"
        disabled={locked}
        value={m.enabled ? 'on' : 'off'}
        options={[
          { value: 'on', label: '使う' },
          { value: 'off', label: '使わない' },
        ]}
        onChange={(v) => void update({ ...m, enabled: v === 'on' })}
        hint="選ぶとすぐ保存されます。索引が無い作業フォルダでは、使うにしても何もしません。"
      />

      <form
        className="epform settings-block"
        aria-label="埋め込みの設定"
        onSubmit={(e) => void submit(e)}
      >
        <h3 className="settings-h3">埋め込み（文章を数の並びに変えるモデル）</h3>
        <fieldset className="field">
          <legend>どこで計算するか</legend>
          <div className="radios">
            <label>
              <input
                type="radio"
                name="memory-source"
                checked={source === 'builtin'}
                onChange={() => setSource('builtin')}
              />
              内蔵のモデル（この PC の中だけで計算）
            </label>
            <label>
              <input
                type="radio"
                name="memory-source"
                checked={source === 'endpoint'}
                onChange={() => setSource('endpoint')}
              />
              接続先のモデル
            </label>
          </div>
        </fieldset>
        {source === 'endpoint' ? (
          <>
            <div className="field">
              <label htmlFor="memory-endpoint">接続先</label>
              <select
                id="memory-endpoint"
                value={endpointId ?? ''}
                onChange={(e) => {
                  setEndpointId(e.target.value === '' ? null : e.target.value);
                  setModels(null);
                }}
              >
                <option value="">使用中の接続先と同じ{active ? `（${active.name}）` : ''}</option>
                {settings.endpoints.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
              {target?.external ? (
                <p className="warn-text">
                  この接続先はインターネット上にあります。索引を作るとき、作業フォルダのファイルの中身がそこへ送られます（作る前に
                  CLI が量を見せて確かめます）。
                </p>
              ) : null}
            </div>
            <div className="field">
              <label htmlFor="memory-model">埋め込みのモデル</label>
              <div className="field-row">
                {choices ? (
                  <select
                    id="memory-model"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                  >
                    <option value="">（選んでください）</option>
                    {choices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.id}
                        {c.chatLikely ? '' : '（埋め込み用）'}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="memory-model"
                    className="mono"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="text-embedding-…"
                    spellCheck={false}
                  />
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  disabled={loading || !target}
                  onClick={() => void fetchModels()}
                >
                  {loading ? '取得しています…' : 'モデル一覧を取る'}
                </button>
              </div>
              <p className="settings-hint">空のままだと索引を作れません（推測で選ばないため）。</p>
            </div>
          </>
        ) : null}
        <div className="row-actions">
          <button type="submit" className="btn btn-secondary" disabled={locked}>
            保存する
          </button>
          {saved ? <span className="saved-note">保存しました</span> : null}
        </div>
        <p className="settings-hint">
          埋め込みを変えると、今までの索引はそのままでは使えません（
          <span className="mono">akari index build</span> で作り直す）。
        </p>
      </form>

      <div className="settings-block">
        <h3 className="settings-h3">内蔵のモデル</h3>
        {builtin ? (
          <ul className="settings-list">
            {builtin.models.map((b) => (
              <li key={b.id}>
                <span className="mono">{b.id}</span>（{b.source}）:{' '}
                {b.installed ? `取り込み済み（版 ${b.installed.revision}）` : '未取り込み'}
              </li>
            ))}
            <li>
              埋め込みの係:{' '}
              {builtin.helper
                ? `動いています（${builtin.helper.runtime === 'node' ? 'onnxruntime-node' : 'WebAssembly'}）`
                : '止まっています（要るときに自動で起動し、使われなければ終わります）'}
              {builtin.helper?.fallbackReason ? (
                <span className="warn-text"> {builtin.helper.fallbackReason}</span>
              ) : null}
            </li>
          </ul>
        ) : (
          <p className="settings-hint">読み込んでいます…</p>
        )}
        <p className="settings-hint">
          取り込みと索引づくりは CLI で行います（
          <span className="mono">akari index model import</span>・
          <span className="mono">akari index build</span>）。
        </p>
      </div>
    </section>
  );
}
