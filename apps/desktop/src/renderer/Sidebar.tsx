import { useEffect, useRef, useState } from 'react';
import type {
  AppInfo,
  ConversationSummary,
  SearchResult,
  UiError,
  WorkSummary,
} from '../shared/api';
import { Banner } from './ChatView';
import { formatUpdated, isMac } from './format';
import type { SettingsSection } from './Settings';

export type Lamp = 'unknown' | 'ok' | 'down';

const LAMP_LABEL: Record<Lamp, string> = {
  unknown: '未確認',
  ok: '応答あり',
  down: '到達できません',
};

/** 検索欄の状態。query が空でなければ、一覧の代わりに結果を出す。 */
export type SearchState = {
  query: string;
  results: SearchResult[] | null;
  searching: boolean;
  error: string | null;
};

type Props = {
  conversations: ConversationSummary[];
  listError: string | null;
  selectedId: string | null;
  info: AppInfo | null;
  lamp: Lamp;
  search: SearchState;
  onQuery: (query: string) => void;
  onNew: () => void;
  onSelect: (id: string) => void;
  /** ゴミ箱へ移す。確かめた後に呼ぶ。 */
  onTrash: (id: string) => Promise<UiError | null>;
  settingsOpen: boolean;
  onSettings: (section: SettingsSection) => void;
  /** 作業（エージェント実行。11-roadmap.md「P8 の設計」）。 */
  works: WorkSummary[];
  workOpen: boolean;
  selectedWorkId: string | null;
  onNewWork: () => void;
  onSelectWork: (id: string) => void;
};

export const SEARCH_INPUT_ID = 'conversation-search';

/** 左のサイドバー（docs/spec/08-ui.md「画面構成」）。会話の一覧と検索、接続先、設定への入口。 */
export function Sidebar(props: Props) {
  const { conversations, listError, selectedId, info, lamp, search, settingsOpen, workOpen } =
    props;
  const mod = isMac ? '⌘' : 'Ctrl+';
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<ConversationSummary | null>(null);
  const searching = search.query.trim() !== '';

  // 一覧の行（検索の結果も同じ形で出す）
  const rows: Array<{ c: ConversationSummary; snippet?: string | null }> = searching
    ? (search.results ?? []).map((r) => ({
        c: {
          id: r.id,
          title: r.title,
          updatedAt: r.updatedAt,
          // 件数は一覧から（検索の結果には無い）
          messageCount: conversations.find((x) => x.id === r.id)?.messageCount ?? 0,
          running: r.running,
        },
        snippet: r.snippet,
      }))
    : conversations.map((c) => ({ c }));

  return (
    <nav className="sidebar" aria-label="会話">
      <div className="sidebar-top">
        <button type="button" className="btn btn-primary btn-block" onClick={props.onNew}>
          新しい会話
          <kbd className="kbd">{mod}N</kbd>
        </button>
        <div className="sidebar-search">
          <label htmlFor={SEARCH_INPUT_ID} className="visually-hidden">
            会話を探す
          </label>
          <input
            id={SEARCH_INPUT_ID}
            type="search"
            value={search.query}
            placeholder={`会話を探す（${mod}K）`}
            onChange={(e) => props.onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && search.query !== '') {
                e.preventDefault();
                e.stopPropagation();
                props.onQuery('');
              }
            }}
            spellCheck={false}
          />
        </div>
      </div>
      <div className="sidebar-lists">
        <h2 className="sidebar-heading" aria-live="polite">
          {searching
            ? search.results === null
              ? '探しています…'
              : `検索結果 ${search.results.length} 件`
            : 'チャット'}
        </h2>
        {listError && !searching ? <p className="sidebar-error">{listError}</p> : null}
        {search.error && searching ? <p className="sidebar-error">{search.error}</p> : null}
        {rows.length === 0 && !listError ? (
          <p className="sidebar-empty">
            {searching
              ? search.results === null
                ? ''
                : '当てはまる会話はありません。'
              : 'まだ何もありません。'}
          </p>
        ) : (
          <ul className="convlist">
            {rows.map(({ c, snippet }) => (
              <li key={c.id} className="convrow">
                <button
                  type="button"
                  className="convitem"
                  aria-current={
                    c.id === selectedId && !settingsOpen && !workOpen ? 'page' : undefined
                  }
                  onClick={() => props.onSelect(c.id)}
                  title={c.title || '（無題）'}
                >
                  <span className="convitem-title">{c.title || '（無題）'}</span>
                  {snippet ? <span className="convitem-snippet">{snippet}</span> : null}
                  <span className="convitem-meta">
                    {c.running ? <span className="convitem-running">生成中</span> : null}
                    {formatUpdated(c.updatedAt)}
                  </span>
                </button>
                <button
                  type="button"
                  className="convitem-more"
                  aria-label={`「${c.title || '無題'}」の操作`}
                  aria-expanded={menuFor === c.id}
                  aria-haspopup="true"
                  title="操作"
                  onClick={() => setMenuFor((m) => (m === c.id ? null : c.id))}
                >
                  …
                </button>
                {menuFor === c.id ? (
                  <RowMenu
                    conversation={c}
                    onClose={() => setMenuFor(null)}
                    onTrash={() => {
                      setMenuFor(null);
                      setConfirming(c);
                    }}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {!searching ? (
          <WorkList
            works={props.works}
            selectedId={workOpen && !settingsOpen ? props.selectedWorkId : null}
            newOpen={workOpen && !settingsOpen && props.selectedWorkId === null}
            onNew={props.onNewWork}
            onSelect={props.onSelectWork}
          />
        ) : null}
      </div>
      <div className="sidebar-bottom">
        <EndpointStatus info={info} lamp={lamp} onOpen={() => props.onSettings('endpoints')} />
        <button
          type="button"
          className="sidebar-settings"
          aria-current={settingsOpen ? 'page' : undefined}
          onClick={() => props.onSettings('endpoints')}
        >
          <GearIcon />
          設定
        </button>
      </div>
      {confirming ? (
        <TrashDialog
          conversation={confirming}
          onCancel={() => setConfirming(null)}
          onConfirm={props.onTrash}
          onDone={() => setConfirming(null)}
        />
      ) : null}
    </nav>
  );
}

/** 行の「…」から開く操作。外を押すか Esc で閉じる。 */
function RowMenu(props: {
  conversation: ConversationSummary;
  onClose: () => void;
  onTrash: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(props.onClose);
  close.current = props.onClose;
  useEffect(() => {
    ref.current?.querySelector('button')?.focus();
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.parentElement?.contains(e.target as Node)) close.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close.current();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);
  const running = props.conversation.running;
  return (
    <div className="rowmenu" ref={ref} role="group" aria-label="会話の操作">
      <button
        type="button"
        className="rowmenu-item"
        disabled={running}
        onClick={props.onTrash}
        title={running ? '生成中は移せません。先に停止してください。' : undefined}
      >
        ゴミ箱へ移動
      </button>
      {running ? <p className="rowmenu-note">生成中は移せません</p> : null}
    </div>
  );
}

/** 会話をゴミ箱へ移す前の確認（docs/spec/08-ui.md「破壊的操作の見せ方」）。 */
function TrashDialog(props: {
  conversation: ConversationSummary;
  onCancel: () => void;
  onConfirm: (id: string) => Promise<UiError | null>;
  onDone: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const c = props.conversation;
  const title = c.title || '（無題）';
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby="trash-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        props.onCancel();
      }}
    >
      <h2 id="trash-dialog-title" className="dialog-title">
        ゴミ箱へ移動しますか？
      </h2>
      <p>
        「{title}」には {c.messageCount} 件のメッセージが入っています。
      </p>
      <p className="settings-hint">
        ゴミ箱の中身は30日後に自動で消えます。それまでは、設定の「ゴミ箱」から元に戻せます。
      </p>
      {error ? <Banner kind="error" error={error} /> : null}
      <div className="row-actions dialog-actions">
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void props.onConfirm(c.id).then((err) => {
              setBusy(false);
              if (err) setError(err);
              else props.onDone();
            });
          }}
        >
          ゴミ箱へ移動
        </button>
        <button type="button" className="btn btn-secondary" autoFocus onClick={props.onCancel}>
          やめる
        </button>
      </div>
    </dialog>
  );
}

/** 接続先の状態。押すと設定の「接続先」を開く（docs/spec/08-ui.md「押すと切替」）。 */
function EndpointStatus({
  info,
  lamp,
  onOpen,
}: {
  info: AppInfo | null;
  lamp: Lamp;
  onOpen: () => void;
}) {
  if (!info) return null;
  if (!info.endpoint) {
    return (
      <button type="button" className="endpoint" onClick={onOpen} title="接続先を登録する">
        <span className="lamp lamp-down" aria-hidden="true" />
        <span>接続先: 未登録</span>
      </button>
    );
  }
  const state = LAMP_LABEL[lamp];
  return (
    <button
      type="button"
      className="endpoint"
      onClick={onOpen}
      title={`接続先の状態: ${state}（押すと接続先の設定を開く）`}
    >
      <span className={`lamp lamp-${lamp}`} aria-hidden="true" />
      <span className="endpoint-text">
        <span className="endpoint-name">
          {info.endpoint.name}
          {info.endpoint.external ? <span className="badge-external">外部</span> : null}
          <span className="visually-hidden">（{state}）</span>
        </span>
        {info.endpoint.model ? <span className="endpoint-model">{info.endpoint.model}</span> : null}
      </span>
    </button>
  );
}

function GearIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path
        d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 作業の一覧。見出しの横の「＋」で新しい作業。 */
function WorkList(props: {
  works: WorkSummary[];
  selectedId: string | null;
  newOpen: boolean;
  onNew: () => void;
  onSelect: (id: string) => void;
}) {
  return (
    <section aria-labelledby="work-heading">
      <div className="sidebar-heading-row">
        <h2 id="work-heading" className="sidebar-heading">
          作業
        </h2>
        <button
          type="button"
          className="btn-ghost btn-small sidebar-add"
          aria-current={props.newOpen ? 'page' : undefined}
          onClick={props.onNew}
        >
          ＋ 新しい作業
        </button>
      </div>
      {props.works.length === 0 ? (
        <p className="sidebar-empty">まだありません。</p>
      ) : (
        <ul className="convlist">
          {props.works.map((w) => (
            <li key={w.id} className="convrow">
              <button
                type="button"
                className="convitem"
                aria-current={w.id === props.selectedId ? 'page' : undefined}
                onClick={() => props.onSelect(w.id)}
                title={`${w.title || '（無題）'}\n${w.workspace}`}
              >
                <span className="convitem-title">{w.title || '（無題）'}</span>
                <span className="convitem-meta">
                  {w.state === 'waiting' ? (
                    <span className="convitem-running">承認待ち</span>
                  ) : w.state === 'running' ? (
                    <span className="convitem-running">実行中</span>
                  ) : null}
                  {folderName(w.workspace)} · {formatUpdated(w.updatedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function folderName(p: string): string {
  const parts = p.split(/[\\/]/).filter((x) => x !== '');
  return parts[parts.length - 1] ?? p;
}
