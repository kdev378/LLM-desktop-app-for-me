import { useState, type FormEvent } from 'react';
import type { KeyInput, UiError, WebCheckRow, WebInput, WebView } from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';
import { ConsentBox, ToolsNote, type SectionProps } from './settings-parts';

/**
 * 設定画面の「Web」（docs/spec/15-web.md）。既定は無効。
 * 有効にするときと、有効なまま送り先・承認の扱いを変えるときは、何がどこへ送られるかを見せて同意を取る
 * （`akari web enable` と同じ文）。同意の文はメインが作る。
 */

export function WebSettings({ settings, onChanged }: SectionProps) {
  const w = settings.web;
  const locked = settings.readOnly !== null;
  const [provider, setProvider] = useState(w.provider);
  const [searxngUrl, setSearxngUrl] = useState(w.searxngUrl);
  const [consent, setConsent] = useState(w.consent);
  const [keyMode, setKeyMode] = useState<KeyInput['mode']>('keep');
  const [keyEnv, setKeyEnv] = useState(w.tavilyKey.kind === 'env' ? w.tavilyKey.varName : '');
  const [pending, setPending] = useState<{ input: WebInput; text: string[]; label: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  const [saved, setSaved] = useState(false);
  const [checking, setChecking] = useState(false);
  const [rows, setRows] = useState<WebCheckRow[] | null>(null);

  const draft = (enabled: boolean): WebInput => ({
    enabled,
    consent,
    provider,
    searxngUrl,
    tavilyKey:
      keyMode === 'env' ? { mode: 'env', varName: keyEnv } : { mode: keyMode as 'keep' | 'none' },
  });

  const save = async (input: WebInput, agreedText: string | null) => {
    setBusy(true);
    setError(null);
    const r = await akari.webUpdate({ input, agreedText });
    setBusy(false);
    if (r.ok) {
      setPending(null);
      setKeyMode('keep');
      setSaved(true);
      onChanged(r.value);
    } else setError(r.error);
  };

  /** 同意が要るかをメインに確かめ、要るなら文を見せる。要らなければそのまま保存する。 */
  const submit = async (input: WebInput, label: string) => {
    setError(null);
    setSaved(false);
    const r = await akari.webPreview(input);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    if (r.value.needsConsent) setPending({ input, text: r.value.text, label });
    else await save(input, null);
  };

  const disable = () => {
    // 無効にするときは、書きかけの変更を混ぜない（保存済みの値のまま止める）
    void save(
      {
        enabled: false,
        consent: w.consent,
        provider: w.provider,
        searxngUrl: w.searxngUrl,
        tavilyKey: { mode: 'keep' },
      },
      null,
    );
  };

  const runCheck = async () => {
    setChecking(true);
    setRows(null);
    const r = await akari.webCheck();
    setChecking(false);
    if (r.ok) setRows(r.value);
    else setError(r.error);
  };

  return (
    <section aria-labelledby="settings-web">
      <h2 id="settings-web" className="settings-h2">
        Web
      </h2>
      <p className="settings-lead">Web 検索とページの取得を、エージェントの道具として渡します。</p>
      <ToolsNote />
      <p className="web-state">
        いまは <strong>{w.enabled ? '有効' : '無効'}</strong>
        {w.enabled ? `（検索語の送り先: ${destLabel(w)}）` : '（モデルには渡しません）'}
      </p>
      {pending ? (
        <ConsentBox
          title="確かめてください"
          lines={pending.text}
          agreeLabel={pending.label}
          busy={busy}
          onAgree={() => void save(pending.input, pending.text.join('\n'))}
          onCancel={() => setPending(null)}
        />
      ) : (
        <div className="row-actions">
          {w.enabled ? (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={locked || busy}
              onClick={disable}
            >
              無効にする
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={locked || busy}
              onClick={() => void submit(draft(true), '同意して有効にする')}
            >
              有効にする…
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            disabled={checking}
            onClick={() => void runCheck()}
          >
            {checking ? '確かめています…' : '届くか確かめる'}
          </button>
        </div>
      )}
      <div aria-live="polite">
        {error ? <Banner kind="error" error={error} /> : null}
        {rows ? <CheckRows rows={rows} /> : null}
      </div>

      <form
        className="epform settings-block"
        aria-label="Web 検索の設定"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void submit(draft(w.enabled), '同意して保存');
        }}
      >
        <h3 className="settings-h3">検索の頼み先</h3>
        <fieldset className="field">
          <legend>サービス</legend>
          <div className="radios">
            <label>
              <input
                type="radio"
                name="web-provider"
                checked={provider === 'searxng'}
                onChange={() => setProvider('searxng')}
              />
              SearXNG（自分で立てたサーバ）
            </label>
            <label>
              <input
                type="radio"
                name="web-provider"
                checked={provider === 'tavily'}
                onChange={() => setProvider('tavily')}
              />
              Tavily（外部のサービス・鍵が要る）
            </label>
          </div>
        </fieldset>
        {provider === 'searxng' ? (
          <div className="field">
            <label htmlFor="web-searxng">SearXNG の URL</label>
            <input
              id="web-searxng"
              className="mono"
              value={searxngUrl}
              onChange={(e) => setSearxngUrl(e.target.value)}
              spellCheck={false}
              required
            />
          </div>
        ) : (
          <fieldset className="field">
            <legend>Tavily の鍵</legend>
            <div className="radios">
              <label>
                <input
                  type="radio"
                  name="web-key"
                  checked={keyMode === 'keep'}
                  onChange={() => setKeyMode('keep')}
                />
                今のまま（{keyLabel(w)}）
              </label>
              <label>
                <input
                  type="radio"
                  name="web-key"
                  checked={keyMode === 'env'}
                  onChange={() => setKeyMode('env')}
                />
                環境変数から読む
              </label>
              <label>
                <input
                  type="radio"
                  name="web-key"
                  checked={keyMode === 'none'}
                  onChange={() => setKeyMode('none')}
                />
                使わない
              </label>
            </div>
            {keyMode === 'env' ? (
              <input
                aria-label="Tavily の鍵の環境変数"
                className="mono"
                value={keyEnv}
                onChange={(e) => setKeyEnv(e.target.value)}
                placeholder="TAVILY_API_KEY"
                spellCheck={false}
                required
              />
            ) : null}
            <p className="settings-hint">
              鍵はファイルに保存せず、Akari を起動したときの環境変数から読みます。
            </p>
          </fieldset>
        )}
        <fieldset className="field">
          <legend>検索の承認</legend>
          <div className="radios">
            <label>
              <input
                type="radio"
                name="web-consent"
                checked={consent === 'perRun'}
                onChange={() => setConsent('perRun')}
              />
              実行ごとに最初の1回、検索語を見せて聞く
            </label>
            <label>
              <input
                type="radio"
                name="web-consent"
                checked={consent === 'once'}
                onChange={() => setConsent('once')}
              />
              聞かない（検索語は毎回表示する）
            </label>
          </div>
        </fieldset>
        <div className="row-actions">
          <button type="submit" className="btn btn-secondary" disabled={locked || busy}>
            保存する
          </button>
          {saved ? <span className="saved-note">保存しました</span> : null}
        </div>
        <p className="settings-hint">
          有効なまま送り先や承認の扱いを変えるときは、保存の前にもう一度確かめます。
        </p>
      </form>
    </section>
  );
}

function destLabel(w: WebView): string {
  return w.provider === 'searxng' ? `SearXNG（${w.searxngUrl}）` : 'Tavily';
}

function keyLabel(w: WebView): string {
  const k = w.tavilyKey;
  if (k.kind === 'none') return 'なし';
  if (k.kind === 'saved') return 'この PC に保存済み';
  return `環境変数 ${k.varName}${k.present ? '' : '・いま値がありません'}`;
}

function CheckRows({ rows }: { rows: WebCheckRow[] }) {
  return (
    <ul className="checkrows">
      {rows.map((r) => (
        <li key={r.item} className={r.ok === false ? 'is-ng' : r.ok ? 'is-ok' : ''}>
          <span aria-hidden="true">{r.ok === true ? '✓' : r.ok === false ? '✗' : '・'}</span>{' '}
          <strong>{r.item}</strong>: {r.detail}
          {r.hint ? <span className="settings-hint"> → {r.hint}</span> : null}
        </li>
      ))}
    </ul>
  );
}
