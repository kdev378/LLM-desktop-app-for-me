import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ApplyResult,
  FileDiffView,
  FolderInfo,
  ProjectContextView,
  UiError,
  UndoView,
  WorkDecision,
  WorkEvent,
  WorkPermission,
  WorkPreview,
  WorkView as WorkViewData,
} from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';
import { CodeLayout, useRepo, useShowFiles, type RightView } from './CodePanes';
import { DiffText } from './DiffText';
import { CodeApplyContext, Markdown } from './Markdown';
import { Reasoning, UserBubble } from './Message';
import { formatBytes, isMac } from './format';
import { LampIcon } from './icons';
import {
  PERMISSION_HINT,
  PERMISSION_LABEL,
  buildTimeline,
  describeEnd,
  type RunEndItem,
  type RunStartItem,
  type ToolItem,
} from './work-timeline';
import { WorkComposer, useWorkAttachments } from './WorkComposer';
import { ProjectContextLine } from './ProjectView';

/** プロジェクトの中で新しい作業を始めるときの初期値（06-work-and-code.md「P8c」）。 */
export type WorkProjectStart = {
  id: string;
  workspace: string | null;
  permission: WorkPermission | null;
  context: ProjectContextView;
};

/**
 * 作業の画面（docs/spec/11-roadmap.md「P8 の設計」P8a）。
 * workId が null なら「新しい作業」のフォーム、あればその作業の流れと、続けて指示する欄。
 */
export function WorkScreen(props: {
  workId: string | null;
  endpointProblem: UiError | null;
  onStarted: (workId: string) => void;
  onOpenEndpointSettings: () => void;
  newProject: WorkProjectStart | null;
}) {
  if (props.workId === null) {
    return (
      <NewWork
        key={props.newProject?.id ?? 'none'}
        project={props.newProject}
        endpointProblem={props.endpointProblem}
        onStarted={props.onStarted}
        onOpenEndpointSettings={props.onOpenEndpointSettings}
      />
    );
  }
  return <WorkRun key={props.workId} workId={props.workId} />;
}

const PERMISSIONS: WorkPermission[] = ['ask', 'autoEdit', 'full'];
const mod = isMac ? '⌘' : 'Ctrl+';

// ---------------- 新しい作業 ----------------

function NewWork(props: {
  project: WorkProjectStart | null;
  endpointProblem: UiError | null;
  onStarted: (workId: string) => void;
  onOpenEndpointSettings: () => void;
}) {
  const [folder, setFolder] = useState('');
  const [info, setInfo] = useState<FolderInfo | null>(null);
  const [folderError, setFolderError] = useState<UiError | null>(null);
  const [checking, setChecking] = useState(false);
  const [recent, setRecent] = useState<string[]>([]);
  const [permission, setPermission] = useState<WorkPermission>(props.project?.permission ?? 'ask');
  const [prompt, setPrompt] = useState('');
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<UiError | null>(null);
  const checkSeq = useRef(0);
  const workspace = info?.path ?? null;
  const repo = useRepo(workspace);
  const attach = useWorkAttachments(workspace);
  const [showFiles, setShowFiles] = useShowFiles();
  const [right, setRight] = useState<RightView | null>(null);
  useEffect(() => setRight(null), [workspace]);

  useEffect(() => {
    void akari.recentFolders().then((r) => {
      if (r.ok) setRecent(r.value);
    });
  }, []);

  const check = useCallback(async (dir: string) => {
    const seq = ++checkSeq.current;
    setFolder(dir);
    setInfo(null);
    setFolderError(null);
    if (dir.trim() === '') return;
    setChecking(true);
    const r = await akari.checkFolder(dir.trim());
    if (seq !== checkSeq.current) return;
    setChecking(false);
    if (r.ok) {
      setInfo(r.value);
      setFolder(r.value.path);
    } else setFolderError(r.error);
  }, []);

  // プロジェクトの作業フォルダを最初の値にする（変えられる）
  const projectFolder = props.project?.workspace ?? null;
  useEffect(() => {
    if (projectFolder) void check(projectFolder);
  }, [check, projectFolder]);

  const pick = async () => {
    const r = await akari.pickFolder();
    if (!r.ok) {
      setFolderError(r.error);
      return;
    }
    if (r.value) {
      checkSeq.current++;
      setFolder(r.value.path);
      setInfo(r.value);
      setFolderError(null);
      setChecking(false);
    }
  };

  const canStart = info !== null && prompt.trim() !== '' && !starting && !checking;
  const start = async () => {
    if (!canStart || !info) return;
    setStarting(true);
    setStartError(null);
    const attachments = attach.inputs();
    const r = await akari.startWork({
      workspace: info.path,
      permission,
      prompt,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(props.project ? { projectId: props.project.id } : {}),
    });
    setStarting(false);
    if (r.ok) props.onStarted(r.value.workId);
    else setStartError(r.error);
  };

  return (
    <CodeLayout
      workspace={workspace}
      repo={repo}
      showFiles={showFiles}
      right={right}
      onRight={setRight}
      onAttach={(path) => void attach.addPath(path)}
    >
      <main className="chat work" aria-label="新しい作業">
        <header className="chat-header work-header">
          <h1 className="chat-title">新しい作業</h1>
          {props.project ? (
            <span className="chat-project">
              プロジェクト「{props.project.context.projectName}」
            </span>
          ) : null}
          {workspace ? <FilesToggle shown={showFiles} onChange={setShowFiles} /> : null}
        </header>
        <div className="chat-scroll">
          <div className="chat-column work-form">
            <p className="settings-lead">
              フォルダの中のファイルを読み書きし、コマンドを実行して作業します（
              <span className="mono">akari run</span> と同じ）。
            </p>

            <div className="field">
              <label htmlFor="work-folder">作業フォルダ</label>
              <div className="field-row">
                <input
                  id="work-folder"
                  type="text"
                  value={folder}
                  spellCheck={false}
                  placeholder="フォルダのパス"
                  aria-invalid={folderError !== null}
                  aria-describedby={folderError ? 'work-folder-error' : undefined}
                  onChange={(e) => {
                    checkSeq.current++;
                    setFolder(e.target.value);
                    setInfo(null);
                    setFolderError(null);
                    setChecking(false);
                  }}
                  onBlur={() => {
                    if (folder.trim() !== '' && !info) void check(folder);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void check(folder);
                    }
                  }}
                />
                <button type="button" className="btn btn-secondary" onClick={() => void pick()}>
                  選ぶ…
                </button>
              </div>
              {folderError ? (
                <div id="work-folder-error">
                  <Banner kind="error" error={folderError} />
                </div>
              ) : null}
              {recent.length > 0 ? (
                <div className="recent-folders" role="group" aria-label="最近の作業フォルダ">
                  <span className="settings-hint">最近:</span>
                  {recent.map((r) => (
                    <button
                      key={r}
                      type="button"
                      className="chip"
                      title={r}
                      aria-pressed={info?.path === r}
                      onClick={() => void check(r)}
                    >
                      {baseName(r)}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            <PermissionPicker name="work-permission" value={permission} onChange={setPermission} />

            <div className="field">
              <label htmlFor="work-prompt">やってほしいこと</label>
              <WorkComposer
                id="work-prompt"
                rows={5}
                value={prompt}
                placeholder="例: README の手順どおりにテストを実行して、失敗しているものを直して"
                onChange={setPrompt}
                onSubmit={() => void start()}
                submitOnEnter={false}
                files={repo.listing?.files ?? []}
                attach={attach}
                canUseWorkspace={workspace !== null}
              />
            </div>

            {props.project ? <ProjectContextLine context={props.project.context} /> : null}
            <div aria-live="polite">
              {checking ? <p className="settings-hint">フォルダを確かめています…</p> : null}
              {info ? <StartSummary info={info} permission={permission} /> : null}
              {startError ? <Banner kind="error" error={startError} /> : null}
              {!startError && props.endpointProblem ? (
                <>
                  <Banner kind="error" error={props.endpointProblem} />
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={props.onOpenEndpointSettings}
                  >
                    接続先の設定を開く
                  </button>
                </>
              ) : null}
            </div>

            <div className="row-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={!canStart}
                onClick={() => void start()}
              >
                {starting ? '準備しています…' : '始める'}
                <kbd className="kbd">{mod}Enter</kbd>
              </button>
              {!info && !checking ? (
                <span className="settings-hint">作業フォルダを選ぶと始められます。</span>
              ) : null}
            </div>
          </div>
        </div>
      </main>
    </CodeLayout>
  );
}

/** ファイルの欄の出し入れ。 */
function FilesToggle({ shown, onChange }: { shown: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      className="btn btn-secondary btn-small"
      aria-pressed={shown}
      onClick={() => onChange(!shown)}
    >
      {shown ? 'ファイルを隠す' : 'ファイルを表示'}
    </button>
  );
}

/** 始める前の1行（どのフォルダで、どの権限で、コマンドは閉じ込められるか）。 */
function StartSummary({ info, permission }: { info: FolderInfo; permission: WorkPermission }) {
  return (
    <div className="start-summary">
      <p>
        <span className="mono">{info.path}</span> で、権限「{PERMISSION_LABEL[permission]}
        」で始めます。コマンド: {info.sandbox}
      </p>
      {!info.sandboxActive ? (
        <Banner
          kind="warn"
          error={
            info.commandsBlocked
              ? {
                  message:
                    'コマンドを閉じ込められないため、この設定ではコマンドを実行しません（agent.sandbox.mode = required）。',
                }
              : {
                  message:
                    'コマンドは閉じ込めずに実行されます。作業フォルダの外への書き込みや秘密のファイルの読み取りを、コマンドからは塞げません。',
                }
          }
        />
      ) : null}
    </div>
  );
}

/** 権限を選ぶ。「全部自動」は、何が自動になるかを見せて確かめてから切り替える（05-agent.md「承認モデル」）。 */
function PermissionPicker(props: {
  name: string;
  value: WorkPermission;
  onChange: (p: WorkPermission) => void;
  compact?: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const choose = (p: WorkPermission) => {
    if (p === 'full' && props.value !== 'full') setConfirming(true);
    else {
      setConfirming(false);
      props.onChange(p);
    }
  };
  return (
    <fieldset className={`field permission ${props.compact ? 'permission-compact' : ''}`}>
      <legend>権限</legend>
      <div className="segmented">
        {PERMISSIONS.map((p) => (
          <label key={p} className={p === props.value ? 'is-on' : ''}>
            <input
              type="radio"
              name={props.name}
              checked={p === props.value}
              onChange={() => choose(p)}
            />
            {PERMISSION_LABEL[p]}
          </label>
        ))}
      </div>
      {!props.compact ? <p className="settings-hint">{PERMISSION_HINT[props.value]}</p> : null}
      {confirming ? (
        <div className="confirm" role="group" aria-label="全部自動の確認">
          <p>「全部自動」では、次のことをたずねずに行います。</p>
          <ul>
            <li>作業フォルダの中のファイルの作成・書き換え</li>
            <li>コマンドの実行（テスト・ビルド・パッケージの追加なども）</li>
          </ul>
          <p>
            削除（ファイルの削除と、rm
            などの削除系のコマンド）と秘密のファイルの読み取りは、全部自動でもたずねます。ファイルの変更は後から「すべて元に戻す」で戻せますが、コマンドがしたことは戻せません。
          </p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-danger btn-small"
              onClick={() => {
                setConfirming(false);
                props.onChange('full');
              }}
            >
              全部自動にする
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
      ) : null}
    </fieldset>
  );
}

// ---------------- 作業の流れ ----------------

function WorkRun({ workId }: { workId: string }) {
  const [view, setView] = useState<WorkViewData | null>(null);
  const [loadError, setLoadError] = useState<UiError | null>(null);
  const [events, setEvents] = useState<WorkEvent[]>([]);
  const [actionError, setActionError] = useState<UiError | null>(null);
  const [permission, setPermission] = useState<WorkPermission | null>(null);
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const workspace = view?.workspace || null;
  const repo = useRepo(workspace);
  const attach = useWorkAttachments(workspace);
  const [showFiles, setShowFiles] = useShowFiles();
  const [right, setRight] = useState<RightView | null>(null);
  // 届いた出来事の正本。画面へは描画1回分ずつ写す
  const pending = useRef<WorkEvent[]>([]);
  const loadedSeq = useRef<number | null>(null);
  const early = useRef<Array<{ seq: number; event: WorkEvent }>>([]);
  const frame = useRef<number | null>(null);

  const flush = useCallback(() => {
    frame.current = null;
    setEvents([...pending.current]);
  }, []);

  useEffect(() => {
    let alive = true;
    const off = akari.onWorkEvent((push) => {
      if (push.workId !== workId) return;
      if (loadedSeq.current === null) {
        // 読み込みの返事より先に届いたもの。返事と重なる分は後で除く
        early.current.push({ seq: push.seq, event: push.event });
        return;
      }
      if (push.seq <= loadedSeq.current) return;
      pending.current.push(push.event);
      if (frame.current === null) frame.current = requestAnimationFrame(flush);
    });
    void akari.openWork(workId).then((r) => {
      if (!alive) return;
      if (!r.ok) {
        setLoadError(r.error);
        loadedSeq.current = Number.MAX_SAFE_INTEGER;
        return;
      }
      setView(r.value);
      loadedSeq.current = r.value.seq;
      pending.current = [
        ...r.value.events,
        ...early.current.filter((e) => e.seq > r.value.seq).map((e) => e.event),
      ];
      early.current = [];
      flush();
    });
    return () => {
      alive = false;
      off();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, [workId, flush]);

  const timeline = useMemo(() => buildTimeline(events), [events]);
  const running = timeline.running;
  const waiting = timeline.waiting;
  const chosen = permission ?? timeline.lastPermission ?? 'ask';

  // 下に張り付いていれば、伸びた分だけ追う（読み返している途中なら動かさない）
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });

  const call = async (fn: () => Promise<{ ok: true } | { ok: false; error: UiError }>) => {
    setActionError(null);
    const r = await fn();
    if (!r.ok) setActionError(r.error);
    return r.ok;
  };

  const approve = (callId: string, decision: WorkDecision, feedback?: string) =>
    void call(() =>
      akari.approveWork({ workId, callId, decision, ...(feedback ? { feedback } : {}) }),
    );

  const stop = () => void call(() => akari.stopWork(workId));

  const send = async () => {
    if (prompt.trim() === '' || running || sending) return;
    setSending(true);
    stick.current = true;
    const attachments = attach.inputs();
    const ok = await call(() =>
      akari.continueWork({
        workId,
        permission: chosen,
        prompt,
        ...(attachments.length > 0 ? { attachments } : {}),
      }),
    );
    setSending(false);
    if (ok) {
      setPrompt('');
      attach.clear();
    }
  };

  // 適用で変わったファイルを、その実行の「変更したファイル」に足す（保存は変更記録が正本）
  const onApplied = useCallback(
    (runId: string, r: ApplyResult) => {
      pending.current = pending.current.map((e) =>
        e.type === 'run-end' && e.runId === runId ? { ...e, changedFiles: r.changedFiles } : e,
      );
      flush();
    },
    [flush],
  );

  // 実行が終わったら、ファイルと git の様子を読み直す
  const ends = timeline.items.filter((i) => i.kind === 'run-end').length;
  const seenEnds = useRef<number | null>(null);
  useEffect(() => {
    if (!view) return;
    if (seenEnds.current !== null && ends > seenEnds.current) void repo.reload();
    seenEnds.current = ends;
  }, [ends, view, repo]);

  // Esc で止める（Chat と同じ）
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && running && !e.defaultPrevented) {
        e.preventDefault();
        stop();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // 新しい作業の題は、最初の発言が保存されてから付く。それまでは発言から出す
  const firstUser = timeline.items.find((i) => i.kind === 'user');
  const title =
    view?.title ||
    (firstUser && firstUser.kind === 'user' ? firstUser.text.slice(0, 40) : '') ||
    '（無題）';
  const lastEnd = [...timeline.items].reverse().find((i) => i.kind === 'run-end') as
    RunEndItem | undefined;

  return (
    <CodeLayout
      workspace={workspace}
      repo={repo}
      showFiles={showFiles}
      right={right}
      onRight={setRight}
      onAttach={(path) => void attach.addPath(path)}
      apply={{ workId, onApplied }}
    >
      <main className="chat work" aria-label={title}>
        <header className="chat-header work-header">
          <div className="work-header-text">
            <h1 className="chat-title">{title}</h1>
            {view ? (
              <p className="work-folder mono" title={view.workspace}>
                {view.workspace}
              </p>
            ) : null}
          </div>
          {workspace ? <FilesToggle shown={showFiles} onChange={setShowFiles} /> : null}
        </header>
        {running?.permission === 'full' ? (
          <div className="full-auto-bar" role="status">
            全部自動で実行中: 編集とコマンドをたずねずに行っています（削除はたずねます）。
          </div>
        ) : null}
        <div
          className="chat-scroll"
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          <div className="chat-column">
            {loadError ? <Banner kind="error" error={loadError} /> : null}
            {view?.fromStore && timeline.items.length > 0 ? (
              <p className="settings-hint work-restored">
                保存した記録から表示しています。承認のやり取りと、承認の前に見せた差分は保存していないため出ません。
              </p>
            ) : null}
            {timeline.items.map((item) => {
              switch (item.kind) {
                case 'run-start':
                  return <RunStart key={item.key} item={item} />;
                case 'user':
                  return (
                    <div key={item.key} className="msg">
                      {item.attachments.length > 0 ? (
                        <ul className="msg-attachments" aria-label="付けたファイル">
                          {item.attachments.map((a, i) => (
                            <li key={i} className="attachment-chip">
                              <span className="attachment-icon" aria-hidden="true">
                                📄
                              </span>
                              <span className="attachment-name mono" title={a.name}>
                                {a.name}
                              </span>
                              <span className="attachment-size">
                                {formatBytes(a.bytes)}
                                {a.truncated ? '・先頭だけ送りました' : ''}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <UserBubble text={item.text} />
                    </div>
                  );
                case 'reasoning':
                  return <Reasoning key={item.key} text={item.text} />;
                case 'text':
                  return (
                    <div key={item.key} className="msg work-text">
                      <CodeApplyContext.Provider
                        value={{
                          onApply: (path, content) => {
                            if (item.runId)
                              setRight({ kind: 'apply', runId: item.runId, path, content });
                          },
                          disabledReason: running
                            ? '実行が終わってから適用できます'
                            : item.runId
                              ? null
                              : 'どの実行の応答か分からないため、適用できません',
                        }}
                      >
                        <Markdown text={item.text} />
                      </CodeApplyContext.Provider>
                    </div>
                  );
                case 'notice':
                  return (
                    <p key={item.key} className={`work-notice work-notice-${item.level}`}>
                      {item.level === 'warn' ? '! ' : ''}
                      {item.message}
                    </p>
                  );
                case 'tool':
                  return (
                    <ToolRow
                      key={item.key}
                      item={item}
                      live={running !== null}
                      onDecide={(d, feedback) => approve(item.callId, d, feedback)}
                    />
                  );
                case 'run-end':
                  return (
                    <RunEnd
                      key={item.key}
                      item={item}
                      workId={workId}
                      latest={item === lastEnd}
                      busy={running !== null}
                      onUndone={() => void repo.reload()}
                    />
                  );
              }
            })}
          </div>
        </div>
        <div className="chat-bottom">
          <div className="chat-column">
            <div aria-live="polite" className="status-region">
              {running ? (
                <div className="work-status">
                  {waiting ? (
                    <span className="work-waiting">
                      承認待ち: 「{waiting.name}」を行ってよいか、上の枠で選んでください
                    </span>
                  ) : (
                    <span className="waiting">
                      <LampIcon className="lamp-pulse" />
                      実行中…
                    </span>
                  )}
                  <button type="button" className="btn btn-stop btn-small" onClick={stop}>
                    止める
                    <kbd className="kbd">Esc</kbd>
                  </button>
                </div>
              ) : null}
              {actionError ? <Banner kind="error" error={actionError} /> : null}
            </div>
            {view ? (
              <div className="work-continue">
                {view.project ? <ProjectContextLine context={view.project} /> : null}
                <label htmlFor="work-continue" className="visually-hidden">
                  続けて指示する
                </label>
                <WorkComposer
                  id="work-continue"
                  rows={2}
                  value={prompt}
                  disabled={running !== null}
                  placeholder={
                    running
                      ? '実行が終わると、続けて指示できます'
                      : '続けて指示する（同じ作業フォルダで）'
                  }
                  onChange={setPrompt}
                  onSubmit={() => void send()}
                  submitOnEnter
                  files={repo.listing?.files ?? []}
                  attach={attach}
                  canUseWorkspace={workspace !== null}
                />
                <div className="work-continue-row">
                  <PermissionPicker
                    name="work-continue-permission"
                    value={chosen}
                    onChange={setPermission}
                    compact
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={prompt.trim() === '' || running !== null || sending}
                    onClick={() => void send()}
                  >
                    {sending ? '準備しています…' : '送る'}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </main>
    </CodeLayout>
  );
}

function RunStart({ item }: { item: RunStartItem }) {
  return (
    <div className="run-start" role="note">
      <span>実行</span>
      {item.model ? <span className="mono">{item.model}</span> : null}
      {item.permission ? <span>権限: {PERMISSION_LABEL[item.permission]}</span> : null}
      {item.sandbox ? <span>コマンド: {item.sandbox}</span> : null}
      {item.instructionFiles.length > 0 ? (
        <span>指示ファイル: {item.instructionFiles.join(', ')}</span>
      ) : null}
    </div>
  );
}

const DECISION_DONE: Record<WorkDecision, string> = {
  allow: '許可しました',
  'allow-session': 'この実行中は許可しました',
  deny: '拒否しました',
  abort: '実行を中止しました',
};

/** 道具の呼び出し1件。承認待ちなら、その場で答えられる枠を出す。 */
function ToolRow(props: {
  item: ToolItem;
  live: boolean;
  onDecide: (d: WorkDecision, feedback?: string) => void;
}) {
  const { item } = props;
  const [denying, setDenying] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [answered, setAnswered] = useState(false);
  const asking = props.live && item.approval && !item.approval.resolved && !item.result;
  const status = item.result
    ? item.result.ok
      ? { mark: '✓', cls: 'ok', label: '成功' }
      : { mark: '✗', cls: 'ng', label: '失敗' }
    : asking
      ? { mark: '?', cls: 'ask', label: '承認待ち' }
      : props.live
        ? { mark: '…', cls: 'run', label: '実行中' }
        : { mark: '·', cls: 'run', label: '結果なし' };
  const preview = item.approval?.preview ?? item.preview;

  return (
    <div className={`tool tool-${status.cls}`}>
      <div className="tool-head">
        <span className={`tool-mark tool-mark-${status.cls}`} aria-label={status.label}>
          {status.mark}
        </span>
        <span className="tool-name mono">{item.name}</span>
        <span className="tool-summary mono" title={item.summary}>
          {item.summary}
        </span>
        {item.result ? <span className="tool-result">{item.result.summary}</span> : null}
      </div>
      {asking && item.approval ? (
        <div className="approval" role="group" aria-label={`「${item.name}」の承認`}>
          <p className="approval-prompt">{item.approval.prompt}</p>
          {preview ? <PreviewBox preview={preview} /> : null}
          {denying ? (
            <div className="approval-deny">
              <label htmlFor={`deny-${item.callId}`}>
                拒否する理由（モデルへ伝えます。空でもよい）
              </label>
              <textarea
                id={`deny-${item.callId}`}
                rows={2}
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
              />
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-danger btn-small"
                  disabled={answered}
                  onClick={() => {
                    setAnswered(true);
                    props.onDecide('deny', feedback.trim() || undefined);
                  }}
                >
                  拒否する
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={() => setDenying(false)}
                >
                  戻る
                </button>
              </div>
            </div>
          ) : (
            <div className="row-actions">
              {item.approval.choices.map((c) =>
                c.decision === 'deny' ? (
                  <button
                    key={c.decision}
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => setDenying(true)}
                  >
                    拒否して理由を書く…
                  </button>
                ) : (
                  <button
                    key={c.decision}
                    type="button"
                    disabled={answered}
                    className={`btn btn-small ${
                      c.decision === 'allow'
                        ? 'btn-primary'
                        : c.decision === 'abort'
                          ? 'btn-ghost'
                          : 'btn-secondary'
                    }`}
                    onClick={() => {
                      setAnswered(true);
                      props.onDecide(c.decision);
                    }}
                  >
                    {c.label}
                  </button>
                ),
              )}
            </div>
          )}
        </div>
      ) : item.approval?.resolved ? (
        <p className="approval-done">{DECISION_DONE[item.approval.resolved]}</p>
      ) : null}
      {!asking && preview && preview.kind === 'diff' && item.result?.ok ? (
        <details className="tool-details">
          <summary>差分</summary>
          <PreviewBox preview={preview} />
        </details>
      ) : null}
      {item.output !== '' ? (
        <details className="tool-details" open={!item.result && item.risk === 'execute'}>
          <summary>出力（{item.output.length.toLocaleString()}文字）</summary>
          <pre className="tool-output">{item.output}</pre>
        </details>
      ) : null}
    </div>
  );
}

function PreviewBox({ preview }: { preview: WorkPreview }) {
  switch (preview.kind) {
    case 'diff':
      return (
        <>
          <DiffText diff={preview.diff} />
          {preview.truncated ? (
            <p className="settings-hint">差分が長いため、先頭だけ見せています。</p>
          ) : null}
        </>
      );
    case 'command':
      return (
        <div className="preview-command">
          <pre className="mono">{preview.command}</pre>
          <p className="settings-hint">
            場所: <span className="mono">{preview.cwd}</span>
          </p>
        </div>
      );
    case 'delete':
      return (
        <p className="preview-delete">
          <span className="mono">{preview.path}</span> を削除します（{formatBytes(preview.bytes)}
          ）。
        </p>
      );
    case 'text':
      return <pre className="preview-text">{preview.text}</pre>;
  }
}

/** 実行の終わり。変えたファイル・差分・「すべて元に戻す」（05-agent.md「変更記録と取り消し」）。 */
function RunEnd(props: {
  item: RunEndItem;
  workId: string;
  latest: boolean;
  busy: boolean;
  onUndone: () => void;
}) {
  const { item, workId } = props;
  const [diffs, setDiffs] = useState<FileDiffView[] | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [undo, setUndo] = useState<UndoView | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  const files = item.changedFiles;
  const ref = { workId, runId: item.runId };

  const showDiff = async () => {
    if (diffs) {
      setDiffs(null);
      return;
    }
    const r = await akari.diffWork(ref);
    if (r.ok) setDiffs(r.value);
    else setError(r.error);
  };

  const doUndo = async () => {
    setUndoing(true);
    setError(null);
    const r = await akari.undoWork(ref);
    setUndoing(false);
    setConfirming(false);
    if (r.ok) {
      setUndo(r.value);
      setDiffs(null);
      props.onUndone();
    } else setError(r.error);
  };

  return (
    <section
      className={`run-end run-end-${item.reason === 'done' ? 'ok' : 'stop'}`}
      aria-label="実行の終わり"
    >
      <p className="run-end-title">{describeEnd(item.reason)}</p>
      {item.error ? <Banner kind="error" error={{ message: item.error }} /> : null}
      {files.length > 0 ? (
        <>
          <p className="run-end-files-title">この実行で変更したファイル（{files.length}）</p>
          <ul className="run-end-files">
            {files.map((f) => (
              <li key={f} className="mono">
                {f}
              </li>
            ))}
          </ul>
          {!undo ? (
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-secondary btn-small"
                onClick={() => void showDiff()}
              >
                {diffs ? '差分を閉じる' : '差分を見る'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={props.busy || undoing}
                title={props.busy ? '実行中は戻せません' : undefined}
                onClick={() => setConfirming(true)}
              >
                すべて元に戻す…
              </button>
            </div>
          ) : null}
          {confirming ? (
            <div className="confirm" role="group" aria-label="元に戻す確認">
              <p>
                この実行が変更した {files.length} 件のファイルを、実行の前の中身に戻します。
                実行の後にほかで書き換えたファイルは、上書きせずに残します。
              </p>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-danger btn-small"
                  disabled={undoing}
                  onClick={() => void doUndo()}
                >
                  {undoing ? '戻しています…' : '元に戻す'}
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
          ) : null}
          {diffs ? (
            <div className="run-end-diffs">
              {diffs.map((d) => (
                <div key={d.path}>
                  {d.note ? (
                    <p className="settings-hint">
                      <span className="mono">{d.path}</span>: {d.note}
                    </p>
                  ) : (
                    <DiffText diff={d.diff} />
                  )}
                </div>
              ))}
            </div>
          ) : null}
          {undo ? <UndoResult result={undo} /> : null}
        </>
      ) : null}
      {error ? <Banner kind="error" error={error} /> : null}
    </section>
  );
}

function UndoResult({ result }: { result: UndoView }) {
  return (
    <div className="undo-result" role="status">
      {result.restored.length > 0 ? (
        <>
          <p>戻しました（{result.restored.length}）</p>
          <ul>
            {result.restored.map((f) => (
              <li key={f} className="mono">
                ✓ {f}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {result.skipped.length > 0 ? (
        <>
          <p className="warn-text">戻せなかったもの（{result.skipped.length}）</p>
          <ul>
            {result.skipped.map((s) => (
              <li key={s.path}>
                <span className="mono">✗ {s.path}</span> — {s.reason}
              </li>
            ))}
          </ul>
          <p className="settings-hint">
            これらは上書きしていません。中身を確かめてから手で戻してください。
          </p>
        </>
      ) : null}
      {result.restored.length === 0 && result.skipped.length === 0 ? (
        <p>戻すものはありませんでした。</p>
      ) : null}
    </div>
  );
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter((x) => x !== '');
  return parts[parts.length - 1] ?? p;
}
