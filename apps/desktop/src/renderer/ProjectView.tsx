import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  EndpointView,
  ProjectContextView,
  ProjectFileView,
  ProjectInput,
  ProjectView,
  UiError,
  WorkPermission,
} from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';
import { formatBytes, formatUpdated } from './format';
import { PERMISSION_LABEL } from './work-timeline';

/**
 * プロジェクトの画面（docs/spec/08-ui.md「プロジェクトの欄」、06-work-and-code.md「P8c で決めたこと」）。
 * 名前・説明・指示・作業フォルダ・既定のモデルと権限・資料・会話の一覧。
 */
export function ProjectScreen(props: {
  projectId: string;
  onChanged: () => void;
  onOpenChat: (id: string) => void;
  onOpenWork: (id: string) => void;
  onNewChat: (project: ProjectView) => void;
  onNewWork: (project: ProjectView) => void;
  onTrashed: () => void;
}) {
  const { projectId, onChanged } = props;
  const [view, setView] = useState<ProjectView | null>(null);
  const [loadError, setLoadError] = useState<UiError | null>(null);
  const [draft, setDraft] = useState<ProjectInput | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<UiError | null>(null);
  const [saved, setSaved] = useState(false);
  const [fileError, setFileError] = useState<UiError | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [endpoints, setEndpoints] = useState<EndpointView[]>([]);
  const [reading, setReading] = useState<{ name: string; text: string; truncated: boolean } | null>(
    null,
  );
  const [trashing, setTrashing] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const show = useCallback((v: ProjectView, resetDraft: boolean) => {
    setView(v);
    if (resetDraft) setDraft(toInput(v));
  }, []);

  const load = useCallback(async () => {
    const r = await akari.openProject(projectId);
    if (r.ok) {
      show(r.value, true);
      setLoadError(null);
    } else setLoadError(r.error);
  }, [projectId, show]);

  useEffect(() => {
    setView(null);
    setDraft(null);
    setSaveError(null);
    setFileError(null);
    setSaved(false);
    void load();
    void akari.settings().then((r) => {
      if (r.ok) setEndpoints(r.value.endpoints);
    });
    const onFocus = () => void akari.openProject(projectId).then((r) => r.ok && setView(r.value));
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load, projectId]);

  if (loadError) {
    return (
      <main className="chat project" aria-label="プロジェクト">
        <div className="chat-scroll">
          <div className="chat-column">
            <Banner kind="error" error={loadError} />
          </div>
        </div>
      </main>
    );
  }
  if (!view || !draft) {
    return (
      <main className="chat project" aria-label="プロジェクト">
        <div className="chat-scroll">
          <div className="chat-column">
            <p className="settings-hint">読み込んでいます…</p>
          </div>
        </div>
      </main>
    );
  }

  const readOnly = view.readOnly;
  const dirty = JSON.stringify(draft) !== JSON.stringify(toInput(view));
  const set = (patch: Partial<ProjectInput>) => {
    setDraft((d) => (d ? { ...d, ...patch } : d));
    setSaved(false);
  };
  const setDefaults = (patch: Partial<ProjectInput['defaults']>) =>
    set({ defaults: { ...draft.defaults, ...patch } });

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    const r = await akari.updateProject({ id: view.id, input: draft });
    setSaving(false);
    if (r.ok) {
      show(r.value, true);
      setSaved(true);
      onChanged();
    } else setSaveError(r.error);
  };

  // 資料は1つずつ足す（どれが断られたか分かるように）
  const addFiles = async (files: File[]) => {
    setFileError(null);
    const problems: string[] = [];
    for (const f of files) {
      setAdding(f.name);
      const data = new Uint8Array(await f.arrayBuffer());
      const r = await akari.addProjectFile({ id: view.id, file: { name: f.name, data } });
      if (r.ok) setView(r.value);
      else problems.push(r.error.message);
    }
    setAdding(null);
    if (problems.length > 0) {
      setFileError({
        message:
          problems.length === 1 ? problems[0]! : `${problems.length} 個の資料を足せませんでした。`,
        ...(problems.length > 1 ? { detail: problems.join('\n') } : {}),
      });
    }
  };

  const fileCall = async (
    call: Promise<{ ok: true; value: ProjectView } | { ok: false; error: UiError }>,
  ) => {
    setFileError(null);
    const r = await call;
    if (r.ok) setView(r.value);
    else setFileError(r.error);
  };

  const pickFolder = async () => {
    const r = await akari.pickFolder();
    if (!r.ok) setSaveError(r.error);
    else if (r.value) set({ workspace: r.value.path });
  };

  const chats = view.conversations.filter((c) => c.kind === 'chat');
  const works = view.conversations.filter((c) => c.kind === 'agent');

  return (
    <main className="chat project" aria-label={`プロジェクト「${view.name}」`}>
      <header className="chat-header">
        <h1 className="chat-title">{view.name}</h1>
        <div className="row-actions project-starts">
          <button type="button" className="btn btn-primary" onClick={() => props.onNewChat(view)}>
            新しい会話
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => props.onNewWork(view)}>
            新しい作業
          </button>
        </div>
      </header>
      <div className="chat-scroll">
        <div className="chat-column project-form">
          {readOnly ? (
            <Banner
              kind="warn"
              error={{
                message: '新しい版の Akari で保存されたプロジェクトのため、変えられません。',
              }}
            />
          ) : null}
          <ProjectContextLine context={view.context} />

          <section aria-labelledby="project-basics" className="project-section">
            <h2 id="project-basics" className="settings-h3">
              基本
            </h2>
            <div className="field">
              <label htmlFor="project-name">名前</label>
              <input
                id="project-name"
                value={draft.name}
                maxLength={100}
                disabled={readOnly}
                onChange={(e) => set({ name: e.target.value })}
              />
            </div>
            <div className="field">
              <label htmlFor="project-description">説明</label>
              <textarea
                id="project-description"
                className="textarea"
                rows={2}
                value={draft.description}
                maxLength={2000}
                disabled={readOnly}
                placeholder="自分用のメモ（モデルには送りません）"
                onChange={(e) => set({ description: e.target.value })}
              />
            </div>
            <div className="field">
              <label htmlFor="project-instructions">指示</label>
              <textarea
                id="project-instructions"
                className="textarea"
                rows={6}
                value={draft.instructions}
                disabled={readOnly}
                placeholder="例: 回答は日本語で。コードの説明は短く。"
                onChange={(e) => set({ instructions: e.target.value })}
              />
              <p className="settings-hint">
                このプロジェクトの会話と作業で、送るたびにいつも最初に入れます。変えると、次に送るときから使われます。
              </p>
            </div>
            <div className="field">
              <label htmlFor="project-folder">作業フォルダ</label>
              <div className="field-row">
                <input
                  id="project-folder"
                  value={draft.workspace ?? ''}
                  spellCheck={false}
                  disabled={readOnly}
                  placeholder="（決めない）"
                  onChange={(e) =>
                    set({ workspace: e.target.value === '' ? null : e.target.value })
                  }
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={readOnly}
                  onClick={() => void pickFolder()}
                >
                  選ぶ…
                </button>
                {draft.workspace ? (
                  <button
                    type="button"
                    className="btn-ghost btn-small"
                    disabled={readOnly}
                    onClick={() => set({ workspace: null })}
                  >
                    外す
                  </button>
                ) : null}
              </div>
              <p className="settings-hint">新しい作業を始めるときの、最初の作業フォルダです。</p>
            </div>
            <div className="field-row project-defaults">
              <div className="field">
                <label htmlFor="project-endpoint">接続先</label>
                <select
                  id="project-endpoint"
                  value={draft.defaults.endpointId ?? ''}
                  disabled={readOnly}
                  onChange={(e) =>
                    setDefaults({
                      endpointId: e.target.value === '' ? null : e.target.value,
                      ...(e.target.value === '' ? { model: null } : {}),
                    })
                  }
                >
                  <option value="">（今選んでいる接続先）</option>
                  {endpoints.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      {ep.name}
                    </option>
                  ))}
                  {draft.defaults.endpointId &&
                  !endpoints.some((ep) => ep.id === draft.defaults.endpointId) ? (
                    <option value={draft.defaults.endpointId}>（見つからない接続先）</option>
                  ) : null}
                </select>
              </div>
              <div className="field">
                <label htmlFor="project-model">モデル</label>
                <input
                  id="project-model"
                  value={draft.defaults.model ?? ''}
                  spellCheck={false}
                  disabled={readOnly || !draft.defaults.endpointId}
                  placeholder={
                    draft.defaults.endpointId ? '（接続先の既定）' : '接続先を選ぶと決められます'
                  }
                  onChange={(e) =>
                    setDefaults({ model: e.target.value === '' ? null : e.target.value })
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="project-permission">作業の権限</label>
                <select
                  id="project-permission"
                  value={draft.defaults.permission ?? ''}
                  disabled={readOnly}
                  onChange={(e) =>
                    setDefaults({
                      permission: e.target.value === '' ? null : (e.target.value as WorkPermission),
                    })
                  }
                >
                  <option value="">（毎回聞く）</option>
                  {(['ask', 'autoEdit', 'full'] as const).map((p) => (
                    <option key={p} value={p}>
                      {PERMISSION_LABEL[p]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <p className="settings-hint">
              このプロジェクトの会話と作業は、ここで決めた接続先とモデルで送ります（決めなければ、今選んでいる接続先）。
            </p>
            <div className="row-actions" aria-live="polite">
              <button
                type="button"
                className="btn btn-primary"
                disabled={readOnly || !dirty || saving || draft.name.trim() === ''}
                onClick={() => void save()}
              >
                {saving ? '保存しています…' : '保存'}
              </button>
              {dirty ? (
                <button
                  type="button"
                  className="btn-ghost btn-small"
                  onClick={() => {
                    setDraft(toInput(view));
                    setSaveError(null);
                  }}
                >
                  変更を取り消す
                </button>
              ) : saved ? (
                <span className="saved-note">保存しました</span>
              ) : null}
            </div>
            {saveError ? <Banner kind="error" error={saveError} /> : null}
          </section>

          <section
            aria-labelledby="project-files"
            className={`project-section project-files ${dragOver ? 'drag-over' : ''}`}
            onDragOver={(e) => {
              if (readOnly || !e.dataTransfer.types.includes('Files')) return;
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              setDragOver(false);
              if (readOnly || e.dataTransfer.files.length === 0) return;
              e.preventDefault();
              void addFiles([...e.dataTransfer.files]);
            }}
          >
            <h2 id="project-files" className="settings-h3">
              資料
            </h2>
            <p className="settings-hint">
              テキストのファイル（.md・.txt・コードなど）だけ。写しをプロジェクトに保存し、「自動で入れる」にしたものを、送るたびに参考として入れます（合計
              128KB まで。入りきらないものは付けた順に外します）。
            </p>
            {view.files.length === 0 ? (
              <p className="sidebar-empty">まだありません。ここへファイルを落としても足せます。</p>
            ) : (
              <ul className="project-filelist">
                {view.files.map((f) => (
                  <FileRow
                    key={f.id}
                    file={f}
                    readOnly={readOnly}
                    excluded={view.context.excluded.find((x) => x.name === f.name)?.reason ?? null}
                    onInclude={(include) =>
                      void fileCall(
                        akari.setProjectFileIncluded({ id: view.id, fileId: f.id, include }),
                      )
                    }
                    onRead={() =>
                      void akari.readProjectFile({ id: view.id, fileId: f.id }).then((r) => {
                        if (r.ok) setReading(r.value);
                        else setFileError(r.error);
                      })
                    }
                    onRemove={() =>
                      void fileCall(akari.removeProjectFile({ id: view.id, fileId: f.id }))
                    }
                  />
                ))}
              </ul>
            )}
            <div className="row-actions" aria-live="polite">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={readOnly || adding !== null}
                onClick={() => fileInput.current?.click()}
              >
                {adding ? `「${adding}」を足しています…` : '資料を足す…'}
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                aria-hidden="true"
                tabIndex={-1}
                onChange={(e) => {
                  const files = [...(e.target.files ?? [])];
                  e.target.value = '';
                  if (files.length > 0) void addFiles(files);
                }}
              />
            </div>
            {fileError ? <Banner kind="error" error={fileError} /> : null}
          </section>

          <section aria-labelledby="project-conversations" className="project-section">
            <h2 id="project-conversations" className="settings-h3">
              会話
            </h2>
            {view.conversations.length === 0 ? (
              <p className="sidebar-empty">
                まだありません。上の「新しい会話」「新しい作業」で始めるか、サイドバーの会話の「…」から移せます。
              </p>
            ) : (
              <>
                <ConversationList
                  label="チャット"
                  items={chats}
                  onOpen={props.onOpenChat}
                  runningLabel="生成中"
                />
                <ConversationList
                  label="作業"
                  items={works}
                  onOpen={props.onOpenWork}
                  runningLabel="実行中"
                />
              </>
            )}
          </section>

          <section aria-labelledby="project-danger" className="project-section">
            <h2 id="project-danger" className="settings-h3">
              プロジェクトを片付ける
            </h2>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-danger"
                disabled={readOnly}
                onClick={() => setTrashing(true)}
              >
                ゴミ箱へ移動…
              </button>
            </div>
          </section>
        </div>
      </div>
      {reading ? <ReadDialog file={reading} onClose={() => setReading(null)} /> : null}
      {trashing ? (
        <TrashProjectDialog
          project={view}
          onCancel={() => setTrashing(false)}
          onDone={() => {
            setTrashing(false);
            props.onTrashed();
          }}
        />
      ) : null}
    </main>
  );
}

function toInput(v: ProjectView): ProjectInput {
  return {
    name: v.name,
    description: v.description,
    instructions: v.instructions,
    workspace: v.workspace,
    defaults: { ...v.defaults },
  };
}

/**
 * 次に送るときに入れる指示と資料（入力欄の上とプロジェクトの画面に出す）。
 * 外したものは名指しする（黙って外さない）。
 */
export function ProjectContextLine({ context }: { context: ProjectContextView }) {
  const parts = [
    context.hasInstructions ? '指示あり' : null,
    `資料 ${context.files.length} 件 / ${formatBytes(context.totalBytes)}`,
  ].filter((x) => x !== null);
  const truncated = context.files.filter((f) => f.truncated).map((f) => f.name);
  return (
    <div className="project-context" role="status">
      <p className="project-context-line">
        プロジェクト「{context.projectName}」: {parts.join(' · ')}
      </p>
      {context.excluded.length > 0 ? (
        <p className="project-context-excluded">
          入れなかった資料: {context.excluded.map((x) => `${x.name}（${x.reason}）`).join('、')}
        </p>
      ) : null}
      {truncated.length > 0 ? (
        <p className="project-context-excluded">途中まで入れた資料: {truncated.join('、')}</p>
      ) : null}
    </div>
  );
}

function FileRow(props: {
  file: ProjectFileView;
  readOnly: boolean;
  excluded: string | null;
  onInclude: (include: boolean) => void;
  onRead: () => void;
  onRemove: () => void;
}) {
  const f = props.file;
  const [confirm, setConfirm] = useState(false);
  const id = `project-file-${f.id}`;
  return (
    <li className="project-file">
      <label className="project-file-include" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={f.includeByDefault && f.supported}
          disabled={props.readOnly || !f.supported}
          onChange={(e) => props.onInclude(e.target.checked)}
        />
        <span className="project-file-name" title={f.name}>
          {f.name}
        </span>
      </label>
      <span className="project-file-meta">
        {formatBytes(f.bytes)}
        {!f.supported
          ? ' · この版では送れない種類'
          : props.excluded
            ? ` · 今は入れていない（${props.excluded}）`
            : ''}
      </span>
      {confirm ? (
        <span className="project-file-actions">
          <span className="settings-hint">写しを消します</span>
          <button type="button" className="btn btn-danger btn-small" onClick={props.onRemove}>
            外す
          </button>
          <button type="button" className="btn-ghost btn-small" onClick={() => setConfirm(false)}>
            やめる
          </button>
        </span>
      ) : (
        <span className="project-file-actions">
          <button
            type="button"
            className="btn-ghost btn-small"
            disabled={!f.supported}
            onClick={props.onRead}
            aria-label={`「${f.name}」を表示`}
          >
            表示
          </button>
          <button
            type="button"
            className="btn-ghost btn-small"
            disabled={props.readOnly}
            onClick={() => setConfirm(true)}
            aria-label={`「${f.name}」を外す`}
          >
            外す
          </button>
        </span>
      )}
    </li>
  );
}

function ConversationList(props: {
  label: string;
  items: ProjectView['conversations'];
  onOpen: (id: string) => void;
  runningLabel: string;
}) {
  if (props.items.length === 0) return null;
  return (
    <>
      <h3 className="project-list-heading">{props.label}</h3>
      <ul className="convlist project-convlist">
        {props.items.map((c) => (
          <li key={c.id} className="convrow">
            <button type="button" className="convitem" onClick={() => props.onOpen(c.id)}>
              <span className="convitem-title">{c.title || '（無題）'}</span>
              <span className="convitem-meta">
                {c.running ? <span className="convitem-running">{props.runningLabel}</span> : null}
                {formatUpdated(c.updatedAt)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function ReadDialog(props: {
  file: { name: string; text: string; truncated: boolean };
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog dialog-wide"
      aria-labelledby="project-read-title"
      onCancel={(e) => {
        e.preventDefault();
        props.onClose();
      }}
    >
      <h2 id="project-read-title" className="dialog-title">
        {props.file.name}
      </h2>
      <pre className="project-read mono">{props.file.text}</pre>
      {props.file.truncated ? (
        <p className="settings-hint">長いため、最初の部分だけを表示しています。</p>
      ) : null}
      <div className="row-actions dialog-actions">
        <button type="button" className="btn btn-secondary" autoFocus onClick={props.onClose}>
          閉じる
        </button>
      </div>
    </dialog>
  );
}

/** プロジェクトをゴミ箱へ移す前の確認。中の会話も一緒に移ることを数で示す。 */
function TrashProjectDialog(props: {
  project: ProjectView;
  onCancel: () => void;
  onDone: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const p = props.project;
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby="project-trash-title"
      onCancel={(e) => {
        e.preventDefault();
        props.onCancel();
      }}
    >
      <h2 id="project-trash-title" className="dialog-title">
        ゴミ箱へ移動しますか？
      </h2>
      <p>
        プロジェクト「{p.name}」と、中の会話 {p.conversations.length} 件・資料 {p.files.length}{' '}
        件を、一緒にゴミ箱へ移します。
      </p>
      <p className="settings-hint">
        ゴミ箱の中身は30日後に自動で消えます。それまでは、設定の「ゴミ箱」から会話ごと元に戻せます。
      </p>
      {error ? <Banner kind="error" error={error} /> : null}
      <div className="row-actions dialog-actions">
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void akari.trashProject(p.id).then((r) => {
              setBusy(false);
              if (r.ok) props.onDone();
              else setError(r.error);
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
