import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  ApplyPreviewView,
  ApplyResult,
  CodeDiffView,
  CodeFileView,
  CodeListing,
  GitMark,
  UiError,
} from '../shared/api';
import { akari } from './api';
import { Banner } from './ChatView';
import { DiffText } from './DiffText';
import { GIT_MARK_LABEL, buildTree, changedDirs, matchFiles, type TreeNode } from './code-files';
import { formatBytes } from './format';
import { TREE_DRAG_TYPE } from './WorkComposer';

/**
 * Code の画面の左右（docs/spec/06-work-and-code.md「Code」、11-roadmap.md「P8b」）。
 * 左=作業フォルダのファイルと git の様子（読むだけ）、中央=作業の画面、右=ファイルの中身・差分・適用の確認（閉じられる）。
 */

export type RightView =
  | { kind: 'file'; path: string }
  | { kind: 'git-diff' }
  | { kind: 'apply'; runId: string; path: string; content: string };

export type Repo = ReturnType<typeof useRepo>;

/** 作業フォルダのファイル一覧と git の様子。reload で読み直す（実行の終わり・適用・取り消しの後）。 */
export function useRepo(workspace: string | null) {
  const [listing, setListing] = useState<CodeListing | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const reload = useCallback(async () => {
    const n = ++seq.current;
    if (!workspace) {
      setListing(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    const r = await akari.listCodeFiles(workspace);
    if (n !== seq.current) return;
    setLoading(false);
    if (r.ok) {
      setListing(r.value);
      setError(null);
    } else {
      setListing(null);
      setError(r.error);
    }
  }, [workspace]);

  useEffect(() => {
    setListing(null);
    void reload();
  }, [reload]);

  return { listing, error, loading, reload };
}

const FILES_KEY = 'akari.work.showFiles';

/** ファイルの欄を出すか。前回の選び方を覚えておく（画面の好みなので端末に残す）。 */
export function useShowFiles(): [boolean, (v: boolean) => void] {
  const [show, setShow] = useState(() => {
    try {
      return localStorage.getItem(FILES_KEY) !== 'hidden';
    } catch {
      return true;
    }
  });
  const set = useCallback((v: boolean) => {
    setShow(v);
    try {
      localStorage.setItem(FILES_KEY, v ? 'shown' : 'hidden');
    } catch {
      /* 覚えられなくても動く */
    }
  }, []);
  return [show, set];
}

export function CodeLayout(props: {
  workspace: string | null;
  repo: Repo;
  showFiles: boolean;
  right: RightView | null;
  onRight: (v: RightView | null) => void;
  onAttach: (path: string) => void;
  /** 適用できる作業（終わった実行の応答から）。新しい作業の画面では無い。 */
  apply?: { workId: string; onApplied: (runId: string, r: ApplyResult) => void };
  children: ReactNode;
}) {
  const { workspace } = props;
  return (
    <div className={`code-layout ${props.right ? 'has-right' : ''}`}>
      {props.showFiles && workspace ? (
        <FilesPane
          workspace={workspace}
          repo={props.repo}
          selected={props.right?.kind === 'file' ? props.right.path : null}
          onOpen={(path) => props.onRight({ kind: 'file', path })}
          onDiff={() => props.onRight({ kind: 'git-diff' })}
          onAttach={props.onAttach}
        />
      ) : null}
      {props.children}
      {props.right && workspace ? (
        <RightPane
          view={props.right}
          workspace={workspace}
          onClose={() => props.onRight(null)}
          onAttach={props.onAttach}
          {...(props.apply ? { apply: props.apply } : {})}
          onChanged={() => void props.repo.reload()}
        />
      ) : null}
    </div>
  );
}

// ---------------- 左: ファイル ----------------

function FilesPane(props: {
  workspace: string;
  repo: Repo;
  selected: string | null;
  onOpen: (path: string) => void;
  onDiff: () => void;
  onAttach: (path: string) => void;
}) {
  const { listing, error, loading } = props.repo;
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const tree = useMemo(() => (listing ? buildTree(listing.files) : []), [listing]);
  const marks = useMemo(
    () => new Map<string, GitMark>((listing?.git?.changes ?? []).map((c) => [c.path, c.status])),
    [listing],
  );
  const dirtyDirs = useMemo(() => changedDirs(listing?.git?.changes ?? []), [listing]);
  const matches = useMemo(
    () => (listing && filter.trim() !== '' ? matchFiles(listing.files, filter.trim(), 200) : null),
    [listing, filter],
  );
  const git = listing?.git ?? null;
  const changes = git?.changes.length ?? 0;
  const toggle = (path: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  return (
    <aside className="code-files" aria-label="作業フォルダのファイル">
      <div className="code-files-head">
        <span className="code-root mono" title={props.workspace}>
          {baseName(props.workspace)}
        </span>
        <button
          type="button"
          className="btn-ghost btn-small"
          onClick={() => void props.repo.reload()}
          disabled={loading}
          title="ファイルと git の様子を読み直します"
        >
          {loading ? '読んでいます…' : '更新'}
        </button>
      </div>
      {git ? (
        <div className="code-git">
          <span className="code-branch" title="ブランチ">
            ⎇ {git.branch ?? '（ブランチなし）'}
          </span>
          {changes > 0 ? (
            <button type="button" className="btn btn-secondary btn-small" onClick={props.onDiff}>
              変更 {changes}件
            </button>
          ) : (
            <span className="settings-hint">変更なし</span>
          )}
        </div>
      ) : null}
      {listing?.gitProblem ? (
        <p className="settings-hint code-git-problem">
          git の様子は読めません: {listing.gitProblem}
        </p>
      ) : null}
      {error ? <Banner kind="error" error={error} /> : null}
      <input
        type="search"
        className="code-filter"
        placeholder="ファイルを絞り込む"
        aria-label="ファイルを絞り込む"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className="code-tree">
        {!listing && loading ? <p className="settings-hint">ファイルを読んでいます…</p> : null}
        {listing && listing.files.length === 0 ? (
          <p className="settings-hint">ファイルがありません。</p>
        ) : null}
        {matches ? (
          <ul className="tree-list" aria-label="絞り込んだファイル">
            {matches.length === 0 ? (
              <li className="settings-hint">当たるファイルはありません。</li>
            ) : null}
            {matches.map((path) => (
              <FileRow
                key={path}
                path={path}
                label={path}
                depth={0}
                mark={marks.get(path)}
                selected={props.selected === path}
                onOpen={props.onOpen}
                onAttach={props.onAttach}
              />
            ))}
          </ul>
        ) : (
          <TreeLevel
            nodes={tree}
            depth={0}
            open={open}
            onToggle={toggle}
            marks={marks}
            dirtyDirs={dirtyDirs}
            selected={props.selected}
            onOpen={props.onOpen}
            onAttach={props.onAttach}
          />
        )}
        {listing?.truncated ? (
          <p className="settings-hint">
            ファイルが多いため、最初の {listing.files.length.toLocaleString()} 件だけ出しています。
          </p>
        ) : null}
      </div>
    </aside>
  );
}

function TreeLevel(props: {
  nodes: TreeNode[];
  depth: number;
  open: Set<string>;
  onToggle: (path: string) => void;
  marks: Map<string, GitMark>;
  dirtyDirs: Set<string>;
  selected: string | null;
  onOpen: (path: string) => void;
  onAttach: (path: string) => void;
}) {
  return (
    <ul className="tree-list" aria-label={props.depth === 0 ? 'ファイルのツリー' : undefined}>
      {props.nodes.map((n) =>
        n.kind === 'dir' ? (
          <li key={n.path}>
            <button
              type="button"
              className="tree-row tree-dir"
              style={{ paddingLeft: 8 + props.depth * 14 }}
              aria-expanded={props.open.has(n.path)}
              onClick={() => props.onToggle(n.path)}
            >
              <span className="tree-caret" aria-hidden="true">
                {props.open.has(n.path) ? '▾' : '▸'}
              </span>
              <span className="tree-name">{n.name}</span>
              {props.dirtyDirs.has(n.path) ? (
                <span className="tree-dot" aria-label="変更を含む">
                  ●
                </span>
              ) : null}
            </button>
            {props.open.has(n.path) ? (
              <TreeLevel {...props} nodes={n.children} depth={props.depth + 1} />
            ) : null}
          </li>
        ) : (
          <FileRow
            key={n.path}
            path={n.path}
            label={n.name}
            depth={props.depth}
            mark={props.marks.get(n.path)}
            selected={props.selected === n.path}
            onOpen={props.onOpen}
            onAttach={props.onAttach}
          />
        ),
      )}
    </ul>
  );
}

function FileRow(props: {
  path: string;
  label: string;
  depth: number;
  mark: GitMark | undefined;
  selected: boolean;
  onOpen: (path: string) => void;
  onAttach: (path: string) => void;
}) {
  return (
    <li
      className={`tree-file ${props.selected ? 'is-selected' : ''}`}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(TREE_DRAG_TYPE, props.path);
        e.dataTransfer.setData('text/plain', props.path);
        e.dataTransfer.effectAllowed = 'copy';
      }}
    >
      <button
        type="button"
        className="tree-row"
        style={{ paddingLeft: 22 + props.depth * 14 }}
        aria-current={props.selected ? 'true' : undefined}
        title={props.path}
        onClick={() => props.onOpen(props.path)}
      >
        <span className="tree-name">{props.label}</span>
        {props.mark ? (
          <span
            className={`git-mark git-mark-${markClass(props.mark)}`}
            aria-label={GIT_MARK_LABEL[props.mark]}
          >
            {props.mark}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        className="btn-ghost btn-icon tree-attach"
        aria-label={`${props.path} を添付`}
        title="作業に添付"
        onClick={() => props.onAttach(props.path)}
      >
        ＋
      </button>
    </li>
  );
}

function markClass(m: GitMark): string {
  return m === '?' ? 'new' : m === 'A' ? 'add' : m === 'D' ? 'del' : m === 'U' ? 'conflict' : 'mod';
}

// ---------------- 右: 中身・差分・適用 ----------------

function RightPane(props: {
  view: RightView;
  workspace: string;
  onClose: () => void;
  onAttach: (path: string) => void;
  apply?: { workId: string; onApplied: (runId: string, r: ApplyResult) => void };
  onChanged: () => void;
}) {
  const { view } = props;
  const title =
    view.kind === 'file'
      ? view.path
      : view.kind === 'git-diff'
        ? '変更（HEAD との差分）'
        : `適用: ${view.path}`;
  // 開いたら右の欄へ焦点を移す（読み上げでも開いたことが分かるように）
  const headRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headRef.current?.focus();
  }, [view]);

  return (
    <aside className="code-right" aria-label={title}>
      <div className="code-right-head">
        <h2 ref={headRef} tabIndex={-1} className="code-right-title mono" title={title}>
          {title}
        </h2>
        <button
          type="button"
          className="btn-ghost btn-icon"
          aria-label="右の欄を閉じる"
          onClick={props.onClose}
        >
          ×
        </button>
      </div>
      <div className="code-right-body">
        {view.kind === 'file' ? (
          <FileView
            key={view.path}
            workspace={props.workspace}
            path={view.path}
            onAttach={props.onAttach}
          />
        ) : view.kind === 'git-diff' ? (
          <GitDiffView workspace={props.workspace} />
        ) : props.apply ? (
          <ApplyView
            key={`${view.runId}:${view.path}:${view.content.length}`}
            workId={props.apply.workId}
            runId={view.runId}
            path={view.path}
            content={view.content}
            onApplied={(r) => {
              props.apply?.onApplied(view.runId, r);
              props.onChanged();
            }}
            onCancel={props.onClose}
          />
        ) : null}
      </div>
    </aside>
  );
}

function FileView(props: { workspace: string; path: string; onAttach: (path: string) => void }) {
  const [file, setFile] = useState<CodeFileView | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  useEffect(() => {
    let alive = true;
    void akari.readCodeFile({ workspace: props.workspace, path: props.path }).then((r) => {
      if (!alive) return;
      if (r.ok) setFile(r.value);
      else setError(r.error);
    });
    return () => {
      alive = false;
    };
  }, [props.workspace, props.path]);

  if (error) return <Banner kind="error" error={error} />;
  if (!file) return <p className="settings-hint">読んでいます…</p>;
  return (
    <>
      <div className="row-actions code-file-actions">
        <span className="settings-hint">{formatBytes(file.bytes)}（読むだけ）</span>
        {file.text !== null ? (
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => props.onAttach(file.path)}
          >
            作業に添付
          </button>
        ) : null}
      </div>
      {file.note ? <p className="settings-hint">{file.note}</p> : null}
      {file.text !== null ? (
        <pre className="code-file-text" aria-label={`${file.path} の中身`}>
          {file.text}
        </pre>
      ) : null}
      {file.truncated ? (
        <p className="settings-hint">長いため、先頭の 1MB だけ出しています。</p>
      ) : null}
    </>
  );
}

function GitDiffView({ workspace }: { workspace: string }) {
  const [diff, setDiff] = useState<CodeDiffView | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  useEffect(() => {
    let alive = true;
    void akari.codeDiff(workspace).then((r) => {
      if (!alive) return;
      if (!r.ok) setError(r.error);
      else if (r.value === null)
        setError({ message: 'このフォルダは git のリポジトリではありません。' });
      else setDiff(r.value);
    });
    return () => {
      alive = false;
    };
  }, [workspace]);

  if (error) return <Banner kind="error" error={error} />;
  if (!diff) return <p className="settings-hint">差分を読んでいます…</p>;
  return (
    <>
      {diff.note ? <p className="settings-hint">{diff.note}</p> : null}
      {diff.diff !== '' ? <DiffText diff={diff.diff} /> : null}
      {diff.truncated ? (
        <p className="settings-hint">差分が長いため、先頭だけ出しています。</p>
      ) : null}
      {diff.untracked.length > 0 ? (
        <>
          <p className="run-end-files-title">
            まだ git に入っていないファイル（{diff.untracked.length}）
          </p>
          <ul className="run-end-files">
            {diff.untracked.map((f) => (
              <li key={f} className="mono">
                {f}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {diff.diff === '' && diff.untracked.length === 0 && !diff.note ? (
        <p className="settings-hint">変更はありません。</p>
      ) : null}
    </>
  );
}

/** 「このファイルへ適用」の確認。差分を見せ、押したら書く（取り消せる）。 */
function ApplyView(props: {
  workId: string;
  runId: string;
  path: string;
  content: string;
  onApplied: (r: ApplyResult) => void;
  onCancel: () => void;
}) {
  const [preview, setPreview] = useState<ApplyPreviewView | null>(null);
  const [error, setError] = useState<UiError | null>(null);
  const [writing, setWriting] = useState(false);
  const [done, setDone] = useState<ApplyResult | null>(null);
  const req = useMemo(
    () => ({ workId: props.workId, runId: props.runId, path: props.path, content: props.content }),
    [props.workId, props.runId, props.path, props.content],
  );
  useEffect(() => {
    let alive = true;
    void akari.previewApply(req).then((r) => {
      if (!alive) return;
      if (r.ok) setPreview(r.value);
      else setError(r.error);
    });
    return () => {
      alive = false;
    };
  }, [req]);

  const write = async () => {
    if (!preview) return;
    setWriting(true);
    setError(null);
    const r = await akari.applyCode({ ...req, expected: preview.expected });
    setWriting(false);
    if (r.ok) {
      setDone(r.value);
      props.onApplied(r.value);
    } else setError(r.error);
  };

  if (done) {
    return (
      <div className="apply-done" role="status">
        <p>
          <span className="mono">{done.path}</span> に書きました。
        </p>
        <p className="settings-hint">
          この実行の「すべて元に戻す」で、ほかの変更と一緒に戻せます。
        </p>
        <button type="button" className="btn btn-secondary btn-small" onClick={props.onCancel}>
          閉じる
        </button>
      </div>
    );
  }
  return (
    <div className="apply-view">
      {error ? <Banner kind="error" error={error} /> : null}
      {!preview && !error ? <p className="settings-hint">差分を作っています…</p> : null}
      {preview ? (
        <>
          <p>
            {preview.exists
              ? preview.unchanged
                ? 'いまの中身と同じです。書いても変わりません。'
                : `「${preview.path}」の中身を、このコードで丸ごと置き換えます。`
              : `「${preview.path}」を新しく作ります。`}
          </p>
          {!preview.unchanged ? <DiffText diff={preview.diff} /> : null}
          {preview.truncated ? (
            <p className="settings-hint">差分が長いため、先頭だけ出しています。</p>
          ) : null}
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary btn-small"
              disabled={writing || preview.unchanged}
              onClick={() => void write()}
            >
              {writing ? '書いています…' : '書き込む'}
            </button>
            <button type="button" className="btn btn-secondary btn-small" onClick={props.onCancel}>
              やめる
            </button>
          </div>
          <p className="settings-hint">書いた後も、この実行の「すべて元に戻す」で戻せます。</p>
        </>
      ) : null}
    </div>
  );
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter((x) => x !== '');
  return parts[parts.length - 1] ?? p;
}
