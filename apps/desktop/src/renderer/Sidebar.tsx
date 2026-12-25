import { useEffect, useRef, useState } from 'react';
import type {
  AppInfo,
  ConversationSummary,
  ProjectRef,
  ProjectSummary,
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
  /** プロジェクト（06-work-and-code.md「P8c」）。 */
  projects: ProjectSummary[];
  selectedProjectId: string | null;
  onNewProject: (name: string) => Promise<UiError | null>;
  onSelectProject: (id: string) => void;
  /** 会話（チャット・作業）をプロジェクトへ移す。null なら外す。 */
  onMove: (conversationId: string, projectId: string | null) => Promise<UiError | null>;
};

/** 「プロジェクトへ移す…」で選んでいる会話。 */
type Moving = { id: string; title: string; project: ProjectRef | null; running: boolean };

export const SEARCH_INPUT_ID = 'conversation-search';

/** 左のサイドバー（docs/spec/08-ui.md「画面構成」）。会話の一覧と検索、接続先、設定への入口。 */
export function Sidebar(props: Props) {
  const { conversations, listError, selectedId, info, lamp, search, settingsOpen, workOpen } =
    props;
  const mod = isMac ? '⌘' : 'Ctrl+';
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<ConversationSummary | null>(null);
  const [moving, setMoving] = useState<Moving | null>(null);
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
          project: conversations.find((x) => x.id === r.id)?.project ?? null,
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
                    {c.project ? <ProjectTag name={c.project.name} /> : null}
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
                    busyLabel="生成中"
                    onClose={() => setMenuFor(null)}
                    onTrash={() => {
                      setMenuFor(null);
                      setConfirming(c);
                    }}
                    onMove={() => {
                      setMenuFor(null);
                      setMoving({
                        id: c.id,
                        title: c.title,
                        project: c.project,
                        running: c.running,
                      });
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
            onMove={(w) =>
              setMoving({
                id: w.id,
                title: w.title,
                project: w.project,
                running: w.state !== null,
              })
            }
          />
        ) : null}
        {!searching ? (
          <ProjectList
            projects={props.projects}
            selectedId={settingsOpen ? null : props.selectedProjectId}
            onNew={props.onNewProject}
            onSelect={props.onSelectProject}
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
      {moving ? (
        <MoveDialog
          target={moving}
          projects={props.projects}
          onCancel={() => setMoving(null)}
          onConfirm={props.onMove}
          onDone={() => setMoving(null)}
        />
      ) : null}
    </nav>
  );
}

/** 行の「…」から開く操作。外を押すか Esc で閉じる。 */
function RowMenu(props: {
  conversation: { running: boolean };
  /** 動いている間の言い方（チャットは「生成中」、作業は「実行中」）。 */
  busyLabel: string;
  onClose: () => void;
  onTrash?: () => void;
  onMove: () => void;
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
  const stopFirst = running ? `${props.busyLabel}は移せません。先に停止してください。` : undefined;
  return (
    <div className="rowmenu" ref={ref} role="group" aria-label="会話の操作">
      <button
        type="button"
        className="rowmenu-item"
        disabled={running}
        onClick={props.onMove}
        title={stopFirst}
      >
        プロジェクトへ移す…
      </button>
      {props.onTrash ? (
        <button
          type="button"
          className="rowmenu-item"
          disabled={running}
          onClick={props.onTrash}
          title={stopFirst}
        >
          ゴミ箱へ移動
        </button>
      ) : null}
      {running ? <p className="rowmenu-note">{props.busyLabel}は移せません</p> : null}
    </div>
  );
}

/** 行に添えるプロジェクト名。 */
function ProjectTag({ name }: { name: string }) {
  return (
    <span className="convitem-project" title={`プロジェクト「${name}」`}>
      {name}
    </span>
  );
}

/** 会話をプロジェクトへ移す・外す（中身は変わらず、どのプロジェクトに入っているかだけが変わる）。 */
function MoveDialog(props: {
  target: Moving;
  projects: ProjectSummary[];
  onCancel: () => void;
  onConfirm: (conversationId: string, projectId: string | null) => Promise<UiError | null>;
  onDone: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  const current = props.target.project?.id ?? '';
  const [choice, setChoice] = useState<string>(current);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const title = props.target.title || '（無題）';
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby="move-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        props.onCancel();
      }}
    >
      <h2 id="move-dialog-title" className="dialog-title">
        プロジェクトへ移す
      </h2>
      <p>「{title}」を入れるプロジェクトを選んでください。</p>
      <label className="field">
        <span className="field-label">プロジェクト</span>
        <select value={choice} onChange={(e) => setChoice(e.target.value)} autoFocus>
          <option value="">（プロジェクトに入れない）</option>
          {props.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <p className="settings-hint">
        移した先のプロジェクトの指示と資料が、次に送るときから使われます。これまでのやりとりは変わりません。
      </p>
      {props.projects.length === 0 ? (
        <p className="settings-hint">
          まだプロジェクトがありません。サイドバーの「プロジェクト」から作れます。
        </p>
      ) : null}
      {error ? <Banner kind="error" error={error} /> : null}
      <div className="row-actions dialog-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || choice === current}
          onClick={() => {
            setBusy(true);
            void props.onConfirm(props.target.id, choice === '' ? null : choice).then((err) => {
              setBusy(false);
              if (err) setError(err);
              else props.onDone();
            });
          }}
        >
          {choice === '' ? 'プロジェクトから外す' : '移す'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={props.onCancel}>
          やめる
        </button>
      </div>
    </dialog>
  );
}

/** プロジェクトの一覧。「＋」で名前を入れて作る。 */
function ProjectList(props: {
  projects: ProjectSummary[];
  selectedId: string | null;
  onNew: (name: string) => Promise<UiError | null>;
  onSelect: (id: string) => void;
}) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<UiError | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = () => {
    if (name.trim() === '' || busy) return;
    setBusy(true);
    void props.onNew(name.trim()).then((err) => {
      setBusy(false);
      if (err) setError(err);
      else {
        setNaming(false);
        setName('');
        setError(null);
      }
    });
  };
  return (
    <section aria-labelledby="project-heading">
      <div className="sidebar-heading-row">
        <h2 id="project-heading" className="sidebar-heading">
          プロジェクト
        </h2>
        <button
          type="button"
          className="btn-ghost btn-small sidebar-add"
          aria-expanded={naming}
          title="新しいプロジェクトを作る"
          onClick={() => {
            setNaming((n) => !n);
            setError(null);
          }}
        >
          ＋ 追加
        </button>
      </div>
      {naming ? (
        <form
          className="sidebar-newproject"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label htmlFor="new-project-name" className="visually-hidden">
            新しいプロジェクトの名前
          </label>
          <input
            id="new-project-name"
            value={name}
            maxLength={100}
            placeholder="プロジェクトの名前"
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setNaming(false);
              }
            }}
          />
          <button
            type="submit"
            className="btn btn-primary btn-small"
            disabled={busy || name.trim() === ''}
          >
            作る
          </button>
          {error ? <p className="sidebar-error">{error.message}</p> : null}
        </form>
      ) : null}
      {props.projects.length === 0 ? (
        <p className="sidebar-empty">まだありません。</p>
      ) : (
        <ul className="convlist">
          {props.projects.map((p) => (
            <li key={p.id} className="convrow">
              <button
                type="button"
                className="convitem"
                aria-current={p.id === props.selectedId ? 'page' : undefined}
                onClick={() => props.onSelect(p.id)}
                title={p.name}
              >
                <span className="convitem-title">{p.name}</span>
                <span className="convitem-meta">会話 {p.conversationCount} 件</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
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
  onMove: (w: WorkSummary) => void;
}) {
  const [menuFor, setMenuFor] = useState<string | null>(null);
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
                  {w.project ? <ProjectTag name={w.project.name} /> : null}
                  {folderName(w.workspace)} · {formatUpdated(w.updatedAt)}
                </span>
              </button>
              <button
                type="button"
                className="convitem-more"
                aria-label={`「${w.title || '無題'}」の操作`}
                aria-expanded={menuFor === w.id}
                aria-haspopup="true"
                title="操作"
                onClick={() => setMenuFor((m) => (m === w.id ? null : w.id))}
              >
                …
              </button>
              {menuFor === w.id ? (
                <RowMenu
                  conversation={{ running: w.state !== null }}
                  busyLabel="実行中"
                  onClose={() => setMenuFor(null)}
                  onMove={() => {
                    setMenuFor(null);
                    props.onMove(w);
                  }}
                />
              ) : null}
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
