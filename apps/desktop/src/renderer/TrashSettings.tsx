import { useEffect, useState } from 'react';
import type { TrashItem, UiError } from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';
import { formatUpdated } from './format';

/**
 * 設定画面の「ゴミ箱」（docs/spec/07-data.md「削除」・11-roadmap.md「P7d の設計」）。
 * 元に戻す・空にする。空にするときは件数を示し、「削除」と打ってもらう（08-ui.md「破壊的操作の見せ方」）。
 */
export function TrashSettings({ onRestored }: { onRestored: () => void }) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  const [emptying, setEmptying] = useState(false);
  const [typed, setTyped] = useState('');
  const [done, setDone] = useState<string | null>(null);

  const load = async () => {
    const r = await akari.listTrash();
    if (r.ok) setItems(r.value);
    else setError(r.error);
  };

  useEffect(() => {
    void load();
  }, []);

  const restore = async (item: TrashItem) => {
    setError(null);
    setDone(null);
    const r =
      item.kind === 'project'
        ? await akari.restoreProject(item.id)
        : await akari.restoreConversation(item.id);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setItems(r.value);
    setDone(
      item.kind === 'project'
        ? `プロジェクト「${item.title}」を、中の会話と一緒に元に戻しました。`
        : `「${item.title || '無題'}」を元に戻しました。`,
    );
    onRestored();
  };

  const empty = async () => {
    setError(null);
    const r = await akari.emptyTrash(typed);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setEmptying(false);
    setTyped('');
    setDone(`${r.value.removed} 件を完全に消しました。`);
    await load();
  };

  return (
    <section aria-labelledby="settings-trash">
      <h2 id="settings-trash" className="settings-h2">
        ゴミ箱
      </h2>
      <p className="settings-lead">
        消した会話とプロジェクトは、30日たつと自動で消えます。それまでは元に戻せます。
      </p>
      <div aria-live="polite">
        {error ? <Banner kind="error" error={error} /> : null}
        {done ? <p className="saved-note">{done}</p> : null}
      </div>
      {items === null ? (
        <p className="settings-hint">読み込んでいます…</p>
      ) : items.length === 0 ? (
        <p className="settings-empty">ゴミ箱は空です。</p>
      ) : (
        <>
          <ul className="eplist">
            {items.map((t) => (
              <li key={t.id} className="epcard" aria-label={`ゴミ箱 ${t.title || '無題'}`}>
                <div className="epcard-head">
                  <span className="epcard-name">{t.title || '（無題）'}</span>
                  {t.kind === 'agent' ? (
                    <span className="badge-muted">作業の会話</span>
                  ) : t.kind === 'project' ? (
                    <span className="badge-muted">プロジェクト</span>
                  ) : null}
                  {t.withProject ? (
                    <span className="badge-muted">プロジェクトと一緒に移したもの</span>
                  ) : null}
                </div>
                <p className="settings-hint">
                  {t.kind === 'project'
                    ? `中の会話 ${t.messageCount} 件`
                    : `${t.messageCount} 件のメッセージ`}
                  {t.deletedAt ? `・${formatUpdated(t.deletedAt)} に削除` : ''}
                  {t.purgeAt
                    ? `・${formatUpdated(t.purgeAt)} に自動で消えます`
                    : '・消した日時が分からないため、自動では消えません'}
                </p>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => void restore(t)}
                  >
                    元に戻す
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {emptying ? (
            <div className="confirm" role="group" aria-label="ゴミ箱を空にする確認">
              <p>
                ゴミ箱の {items.length} 件を完全に消します。<strong>元に戻せません。</strong>
              </p>
              <label htmlFor="trash-confirm">確かめるため「削除」と入力してください</label>
              <input
                id="trash-confirm"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
              />
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-danger btn-small"
                  disabled={typed !== '削除'}
                  onClick={() => void empty()}
                >
                  完全に消す
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={() => {
                    setEmptying(false);
                    setTyped('');
                  }}
                >
                  やめる
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setDone(null);
                setEmptying(true);
              }}
            >
              ゴミ箱を空にする…
            </button>
          )}
        </>
      )}
    </section>
  );
}
