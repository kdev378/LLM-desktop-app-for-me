import { useEffect, useState } from 'react';
import type { CliStatus, UiError } from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';

/**
 * 「ターミナルから使う」（docs/spec/09-security.md「P9 で決めたこと」）。
 * アプリに入っている CLI を、ターミナルから akari で呼べるようにする。やめれば元に戻る。
 */
export function CliSettings() {
  const [status, setStatus] = useState<CliStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiError | null>(null);

  useEffect(() => {
    void akari.cliStatus().then((r) => (r.ok ? setStatus(r.value) : setError(r.error)));
  }, []);

  const act = async (fn: typeof akari.installCli) => {
    setBusy(true);
    setError(null);
    const r = await fn();
    setBusy(false);
    if (r.ok) setStatus(r.value);
    else setError(r.error);
  };

  return (
    <section aria-labelledby="settings-cli">
      <h2 id="settings-cli" className="settings-h2">
        ターミナルから使う
      </h2>
      <p className="settings-lead">
        このアプリには CLI（<span className="mono">akari</span>{' '}
        コマンド）も入っています。つなぐと、ターミナルで <span className="mono">akari</span>{' '}
        と打って使えます。設定・会話・プロジェクトはアプリと共通です。
      </p>
      {status ? (
        <div className="cli-status">
          <p>
            {status.state === 'installed' ? (
              <strong>つないであります。</strong>
            ) : status.state === 'not-installed' ? (
              'まだつないでいません。'
            ) : status.state === 'conflict' ? (
              <strong>つなげません。</strong>
            ) : (
              'この入れ方では使えません。'
            )}
            {status.where ? (
              <>
                {' '}
                <span className="settings-hint">
                  （
                  {status.state === 'installed' || status.state === 'not-installed'
                    ? '置き場所'
                    : '場所'}
                  : <span className="mono">{status.where}</span>）
                </span>
              </>
            ) : null}
          </p>
          {status.note ? <p className="settings-hint">{status.note}</p> : null}
          <div className="row-actions">
            {status.state === 'not-installed' ? (
              <button
                type="button"
                className="btn btn-primary btn-small"
                disabled={busy}
                onClick={() => void act(akari.installCli)}
              >
                {busy ? 'つないでいます…' : 'つなぐ'}
              </button>
            ) : null}
            {status.state === 'installed' ? (
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={busy}
                onClick={() => void act(akari.uninstallCli)}
              >
                {busy ? '外しています…' : 'やめる（元に戻す）'}
              </button>
            ) : null}
          </div>
          {status.state === 'not-installed' && status.needsAdmin ? (
            <p className="settings-hint">
              つなぐときに、Mac のパスワードを聞かれます（/usr/local/bin に置くため）。
            </p>
          ) : null}
          {status.state === 'installed' ? (
            <p className="settings-hint">
              試すには、新しいターミナルで <span className="mono">akari --version</span>{' '}
              と打ちます。
            </p>
          ) : null}
        </div>
      ) : null}
      {error ? <Banner kind="error" error={error} /> : null}
    </section>
  );
}
