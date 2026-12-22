import { useState, type FormEvent } from 'react';
import type {
  McpCheck,
  McpInput,
  McpPreview,
  McpServerView,
  McpTrust,
  SettingsView,
  UiError,
} from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';
import { ConsentBox, Segmented, ToolsNote, type SectionProps } from './settings-parts';

/**
 * 設定画面の「MCP」（docs/spec/13-mcp.md「使う側」）。
 * 登録は、そのプログラムを自分の PC で動かすことと同じ。追加と同意し直しでは、実際に何が動くかを見せ、
 * 「同意して…」を押すまで保存しない。
 */

const TRUST_OPTIONS: Array<{ value: McpTrust; label: string }> = [
  { value: 'ask', label: '毎回聞く' },
  { value: 'readOnly', label: '読み取りは自動' },
  { value: 'full', label: '権限モードに従う' },
];

const TRUST_HINT: Record<McpTrust, string> = {
  ask: '道具を使うたびに聞きます。',
  readOnly:
    'サーバが「読み取りだけ」と申告した道具は聞かずに使います（申告は Akari には確かめられません）。',
  full: '権限モード（ask / auto-edit / full）に従います。full なら聞かずに使います。',
};

export function McpSettings({ settings, onChanged }: SectionProps) {
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  const locked = settings.readOnly !== null;

  const apply = async (
    call: () => Promise<{ ok: true; value: SettingsView } | { ok: false; error: UiError }>,
  ) => {
    setError(null);
    const r = await call();
    if (r.ok) onChanged(r.value);
    else setError(r.error);
    return r.ok;
  };

  return (
    <section aria-labelledby="settings-mcp">
      <h2 id="settings-mcp" className="settings-h2">
        MCP
      </h2>
      <p className="settings-lead">
        ほかのプログラム（MCP サーバ）の道具を、エージェントに使わせます。
      </p>
      <ToolsNote />
      {error ? <Banner kind="error" error={error} /> : null}
      {settings.mcp.length === 0 && !adding ? (
        <p className="settings-empty">まだ登録されていません。</p>
      ) : null}
      <ul className="eplist">
        {settings.mcp.map((s) => (
          <McpRow key={s.id} server={s} locked={locked} apply={apply} />
        ))}
      </ul>
      {adding ? (
        <div className="epcard">
          <McpAddForm
            onCancel={() => setAdding(false)}
            onAdded={(view) => {
              setAdding(false);
              onChanged(view);
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          className="btn btn-secondary"
          disabled={locked}
          onClick={() => setAdding(true)}
        >
          MCP サーバを追加
        </button>
      )}
    </section>
  );
}

function McpRow(props: {
  server: McpServerView;
  locked: boolean;
  apply: (
    call: () => Promise<{ ok: true; value: SettingsView } | { ok: false; error: UiError }>,
  ) => Promise<boolean>;
}) {
  const s = props.server;
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<McpCheck | null>(null);
  const [checkError, setCheckError] = useState<UiError | null>(null);
  const [preview, setPreview] = useState<McpPreview | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [busy, setBusy] = useState(false);

  const runCheck = async () => {
    setChecking(true);
    setCheck(null);
    setCheckError(null);
    const r = await akari.mcpCheck(s.id);
    setChecking(false);
    if (r.ok) setCheck(r.value);
    else setCheckError(r.error);
  };

  const startConsent = async () => {
    setCheckError(null);
    const r = await akari.mcpPreview({ id: s.id });
    if (r.ok) setPreview(r.value);
    else setCheckError(r.error);
  };

  return (
    <li className={`epcard ${s.enabled ? '' : 'epcard-off'}`} aria-label={`MCP ${s.name}`}>
      <div className="epcard-head">
        <span className="epcard-name">{s.name}</span>
        {!s.enabled ? <span className="badge-muted">無効</span> : null}
        {s.consent === 'missing' ? <span className="badge-external">同意なし</span> : null}
        {s.consent === 'changed' ? (
          <span className="badge-danger">同意の後に内容が変わった</span>
        ) : null}
      </div>
      <dl className="epcard-facts">
        <dt>{s.transport === 'stdio' ? 'コマンド' : 'URL'}</dt>
        <dd className="mono">{s.launch}</dd>
        {s.cwd ? (
          <>
            <dt>作業フォルダ</dt>
            <dd className="mono">{s.cwd}</dd>
          </>
        ) : null}
        {s.envNames.length > 0 ? (
          <>
            <dt>渡す環境変数</dt>
            <dd className="mono">{s.envNames.join(', ')}</dd>
          </>
        ) : null}
        {s.bearerEnv ? (
          <>
            <dt>鍵</dt>
            <dd>
              環境変数 <span className="mono">{s.bearerEnv}</span>
            </dd>
          </>
        ) : null}
      </dl>
      <Segmented
        legend="承認"
        name={`trust-${s.id}`}
        disabled={props.locked}
        value={s.trust}
        options={TRUST_OPTIONS}
        onChange={(trust) => void props.apply(() => akari.mcpUpdate({ id: s.id, trust }))}
        hint={TRUST_HINT[s.trust]}
      />
      {preview ? (
        <ConsentBox
          title="同意し直す"
          lines={preview.text.split('\n')}
          agreeLabel="同意する"
          busy={busy}
          onCancel={() => setPreview(null)}
          onAgree={() => {
            setBusy(true);
            void props
              .apply(() => akari.mcpConsent({ id: s.id, fingerprint: preview.fingerprint }))
              .then((ok) => {
                setBusy(false);
                if (ok) setPreview(null);
              });
          }}
        />
      ) : confirmingRemove ? (
        <div className="confirm" role="group" aria-label="削除の確認">
          <p>「{s.name}」の登録を削除しますか？</p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-danger btn-small"
              onClick={() =>
                void props.apply(() => akari.mcpRemove(s.id)).then(() => setConfirmingRemove(false))
              }
            >
              削除する
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => setConfirmingRemove(false)}
            >
              やめる
            </button>
          </div>
        </div>
      ) : (
        <div className="row-actions">
          {s.consent !== 'ok' ? (
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={props.locked}
              onClick={() => void startConsent()}
            >
              内容を確かめて同意する
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={checking}
            onClick={() => void runCheck()}
          >
            {checking ? 'つないでいます…' : 'つながるか確かめる'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            disabled={props.locked}
            onClick={() =>
              void props.apply(() => akari.mcpUpdate({ id: s.id, enabled: !s.enabled }))
            }
          >
            {s.enabled ? '無効にする' : '有効にする'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={props.locked}
            onClick={() => setConfirmingRemove(true)}
          >
            削除
          </button>
        </div>
      )}
      <div aria-live="polite">
        {checkError ? <Banner kind="error" error={checkError} /> : null}
        {check ? <CheckReport check={check} /> : null}
      </div>
    </li>
  );
}

function CheckReport({ check }: { check: McpCheck }) {
  if (check.state !== 'connected') {
    const why =
      check.state === 'unconsented'
        ? '同意していないため、起動していません。'
        : check.state === 'changed'
          ? '同意した後に起動する内容が変わったため、起動していません。'
          : check.state === 'disabled'
            ? '無効にしてあるため、起動していません。'
            : 'つなげませんでした。';
    return (
      <div className="probe probe-ng">
        <p className="probe-title">{why}</p>
        {check.error ? <p className="mono">{check.error}</p> : null}
      </div>
    );
  }
  return (
    <div className="probe probe-ok">
      <p className="probe-title">
        つながりました（{check.ms ?? '?'}ms）。道具 {check.tools.length} 件
      </p>
      {check.tools.length > 0 ? (
        <ul className="probe-facts">
          {check.tools.map((t) => (
            <li key={t.name}>
              <span className="mono">{t.name}</span>
              {t.readOnly ? '（読み取りと申告）' : ''}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function McpAddForm(props: { onCancel: () => void; onAdded: (view: SettingsView) => void }) {
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [url, setUrl] = useState('');
  const [bearerEnv, setBearerEnv] = useState('');
  const [trust, setTrust] = useState<McpTrust>('ask');
  const [preview, setPreview] = useState<{ input: McpInput; p: McpPreview } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiError | null>(null);

  const input = (): McpInput =>
    transport === 'stdio'
      ? {
          transport,
          name,
          command,
          // 1行に1つ。空の行は捨てる（引用符の解釈で迷わせないため）
          args: args.split('\n').filter((a) => a.trim() !== ''),
          trust,
        }
      : { transport, name, url, bearerEnv: bearerEnv.trim() === '' ? null : bearerEnv, trust };

  const review = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const i = input();
    const r = await akari.mcpPreview({ input: i });
    if (r.ok) setPreview({ input: i, p: r.value });
    else setError(r.error);
  };

  const agree = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    const r = await akari.mcpAdd({ input: preview.input, fingerprint: preview.p.fingerprint });
    setBusy(false);
    if (r.ok) props.onAdded(r.value);
    else {
      setPreview(null);
      setError(r.error);
    }
  };

  if (preview) {
    return (
      <div className="epform">
        <h3 className="settings-h3">「{preview.input.name}」を追加する前に</h3>
        <ConsentBox
          title="このサーバを使うと"
          lines={preview.p.text.split('\n')}
          agreeLabel="同意して追加"
          busy={busy}
          onAgree={() => void agree()}
          onCancel={() => setPreview(null)}
        />
        {error ? <Banner kind="error" error={error} /> : null}
      </div>
    );
  }

  return (
    <form className="epform" onSubmit={(e) => void review(e)} aria-label="MCP サーバを追加">
      <h3 className="settings-h3">MCP サーバを追加</h3>
      <div className="field">
        <label htmlFor="mcp-name">名前</label>
        <input
          id="mcp-name"
          className="mono"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="files"
          required
          maxLength={32}
          spellCheck={false}
        />
        <p className="settings-hint">
          英数字・_・- の32文字まで。道具の名前の頭（mcp__名前__）にもなります。
        </p>
      </div>
      <fieldset className="field">
        <legend>つなぎ方</legend>
        <div className="radios">
          <label>
            <input
              type="radio"
              name="mcp-transport"
              checked={transport === 'stdio'}
              onChange={() => setTransport('stdio')}
            />
            この PC でコマンドを起動する
          </label>
          <label>
            <input
              type="radio"
              name="mcp-transport"
              checked={transport === 'http'}
              onChange={() => setTransport('http')}
            />
            HTTP でつなぐ
          </label>
        </div>
      </fieldset>
      {transport === 'stdio' ? (
        <>
          <div className="field">
            <label htmlFor="mcp-command">コマンド</label>
            <input
              id="mcp-command"
              className="mono"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="npx"
              required
              spellCheck={false}
            />
          </div>
          <div className="field">
            <label htmlFor="mcp-args">引数（1行に1つ）</label>
            <textarea
              id="mcp-args"
              className="mono textarea"
              rows={3}
              value={args}
              onChange={(e) => setArgs(e.target.value)}
              placeholder={'-y\n@modelcontextprotocol/server-filesystem\n/path/to/folder'}
              spellCheck={false}
            />
          </div>
        </>
      ) : (
        <>
          <div className="field">
            <label htmlFor="mcp-url">URL</label>
            <input
              id="mcp-url"
              className="mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/mcp"
              required
              spellCheck={false}
            />
          </div>
          <div className="field">
            <label htmlFor="mcp-bearer">鍵（Bearer）を読む環境変数（任意）</label>
            <input
              id="mcp-bearer"
              className="mono"
              value={bearerEnv}
              onChange={(e) => setBearerEnv(e.target.value)}
              placeholder="MCP_TOKEN"
              spellCheck={false}
            />
          </div>
        </>
      )}
      <Segmented
        legend="承認"
        name="mcp-trust-new"
        disabled={false}
        value={trust}
        options={TRUST_OPTIONS}
        onChange={setTrust}
        hint={TRUST_HINT[trust]}
      />
      {error ? <Banner kind="error" error={error} /> : null}
      <div className="row-actions">
        <button type="submit" className="btn btn-primary">
          内容を確かめる
        </button>
        <button type="button" className="btn btn-secondary" onClick={props.onCancel}>
          やめる
        </button>
      </div>
      <p className="settings-hint">
        次の画面で、実際に起動するコマンドを見せます。「同意して追加」を押すまで保存しません。
      </p>
    </form>
  );
}
