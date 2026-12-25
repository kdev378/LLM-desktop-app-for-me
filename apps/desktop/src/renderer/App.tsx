import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppInfo,
  AttachmentInput,
  ChatEvent,
  ConversationSummary,
  ConversationView,
  ProjectContextView,
  ProjectSummary,
  ProjectView,
  RunState,
  UiError,
  WorkSummary,
} from '../shared/api';
import { akari } from './api';
import { Banner, ChatView } from './ChatView';
import { SEARCH_INPUT_ID, Sidebar, type Lamp, type SearchState } from './Sidebar';
import { Settings, type SettingsSection } from './Settings';
import { WorkScreen, type WorkProjectStart } from './WorkView';
import { ProjectScreen } from './ProjectView';
import { SidebarIcon } from './icons';
import { isMac } from './format';

/**
 * 画面全体。持つのは「表示用の写し」だけで、正本はメインプロセスにある
 * （docs/spec/01-architecture.md「状態の持ち主」）。
 */
export function App() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [infoError, setInfoError] = useState<UiError | null>(null);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<ConversationView | null>(null);
  const [loadError, setLoadError] = useState<UiError | null>(null);
  const [runs, setRuns] = useState<Record<string, RunState>>({});
  const [notices, setNotices] = useState<Record<string, string[]>>({});
  const [sendError, setSendError] = useState<UiError | null>(null);
  const [sending, setSending] = useState(false);
  const [lamp, setLamp] = useState<Lamp>('unknown');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [configNoticeOpen, setConfigNoticeOpen] = useState(true);
  // 主領域に出すもの。設定は会話の画面と入れ替わる（docs/spec/11-roadmap.md「P7c の設計」）
  const [screen, setScreen] = useState<'chat' | 'settings' | 'work' | 'project'>('chat');
  // 作業（11-roadmap.md「P8 の設計」）。null なら「新しい作業」
  const [works, setWorks] = useState<WorkSummary[]>([]);
  const [workId, setWorkId] = useState<string | null>(null);
  // プロジェクト（06-work-and-code.md「P8c」）。新しい会話・作業をプロジェクトの中で始めるときの写しも持つ
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [newChatProject, setNewChatProject] = useState<ProjectContextView | null>(null);
  const newChatProjectRef = useRef<ProjectContextView | null>(null);
  newChatProjectRef.current = newChatProject;
  const [newWorkProject, setNewWorkProject] = useState<WorkProjectStart | null>(null);
  // 設定を閉じたら、開く前の画面（チャット・作業・プロジェクト）へ戻る
  const lastMain = useRef<'chat' | 'work' | 'project'>('chat');
  if (screen !== 'settings') lastMain.current = screen;
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('endpoints');
  const [search, setSearch] = useState<SearchState>({
    query: '',
    results: null,
    searching: false,
    error: null,
  });
  // 最後に頼んだ検索の番号。打ち続けている間の古い返事で上書きしない
  const searchSeq = useRef(0);

  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;
  // 生成中の表示の正本（画面に出す前の最新）。runs はこれを描画1回分ずつ写したもの
  const pending = useRef<Record<string, RunState>>({});

  const refreshInfo = useCallback(async () => {
    const r = await akari.info();
    if (r.ok) {
      setInfo(r.value);
      setInfoError(null);
    } else setInfoError(r.error);
  }, []);

  const queryRef = useRef('');
  queryRef.current = search.query;
  const refreshList = useCallback(async () => {
    const r = await akari.listConversations();
    if (r.ok) {
      setConversations(r.value);
      setListError(null);
    } else setListError(r.error.message);
  }, []);

  const refreshWorks = useCallback(async () => {
    const r = await akari.listWork();
    if (r.ok) setWorks(r.value);
  }, []);

  const refreshProjects = useCallback(async () => {
    const r = await akari.listProjects();
    if (r.ok) setProjects(r.value);
  }, []);

  // 作業の始まり・終わり・承認待ちで、一覧の「実行中」「承認待ち」を読み直す
  useEffect(
    () =>
      akari.onWorkEvent((push) => {
        const t = push.event.type;
        if (t === 'run-start' || t === 'run-end' || t === 'approval' || t === 'approval-resolved') {
          void refreshWorks();
        }
      }),
    [refreshWorks],
  );

  const runSearch = useCallback(async (query: string) => {
    const seq = ++searchSeq.current;
    if (query.trim() === '') {
      setSearch({ query, results: null, searching: false, error: null });
      return;
    }
    const r = await akari.searchConversations(query);
    if (seq !== searchSeq.current) return;
    setSearch((s) => ({
      ...s,
      results: r.ok ? r.value : [],
      searching: false,
      error: r.ok ? null : r.error.message,
    }));
  }, []);

  // 打つたびに探さず、手が止まってから探す（全部の会話を読むため）
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onQuery = useCallback(
    (query: string) => {
      setSearch((s) => ({ ...s, query, searching: query.trim() !== '', results: null }));
      if (searchTimer.current) clearTimeout(searchTimer.current);
      searchTimer.current = setTimeout(() => void runSearch(query), 250);
    },
    [runSearch],
  );

  // 終わった生成。読み込みの返事が終わりの知らせより後に届いても、古い途中経過を戻さないため
  const endedRuns = useRef(new Set<string>());
  // 最後に頼んだ読み込みの番号。先に頼んだ読み込みの返事が後から届いたら捨てる
  const loadSeq = useRef(0);

  const loadView = useCallback(async (id: string) => {
    const seq = ++loadSeq.current;
    const r = await akari.openConversation(id);
    if (selectedRef.current !== id || seq !== loadSeq.current) return;
    if (r.ok) {
      setView(r.value);
      setLoadError(null);
      // 再読み込みや切り替えで、走っている生成の途中経過を取り戻す
      const run = r.value.run && !endedRuns.current.has(r.value.run.runId) ? r.value.run : null;
      const next = { ...pending.current };
      if (run) next[id] = run;
      else delete next[id];
      pending.current = next;
      setRuns(next);
    } else {
      setView(null);
      setLoadError(r.error);
    }
  }, []);

  // ---- 生成の出来事。文字の追記は描画1回分ずつまとめて反映する ----
  const frame = useRef<number | null>(null);
  const flush = useCallback(() => {
    frame.current = null;
    setRuns({ ...pending.current });
  }, []);
  const schedule = useCallback(() => {
    if (frame.current === null) frame.current = requestAnimationFrame(flush);
  }, [flush]);

  useEffect(() => {
    const onEvent = (ev: ChatEvent) => {
      const p = pending.current;
      switch (ev.type) {
        case 'started':
          if (endedRuns.current.has(ev.run.runId)) return;
          pending.current = { ...p, [ev.run.conversationId]: ev.run };
          setNotices((n) => ({ ...n, [ev.run.conversationId]: [] }));
          void refreshList();
          // 再生成・編集・「続ける」では、表示する保存済みの範囲が変わるので読み直す
          if (selectedRef.current === ev.run.conversationId) {
            void loadView(ev.run.conversationId).then(flush);
          } else schedule();
          break;
        case 'phase':
        case 'text':
        case 'reasoning': {
          const run = p[ev.conversationId];
          if (!run || run.runId !== ev.runId) return;
          const next: RunState =
            ev.type === 'phase'
              ? { ...run, phase: ev.phase }
              : ev.type === 'text'
                ? { ...run, text: run.text + ev.text }
                : { ...run, reasoning: run.reasoning + ev.text };
          pending.current = { ...p, [ev.conversationId]: next };
          schedule();
          break;
        }
        case 'notice':
          setNotices((n) => ({
            ...n,
            [ev.conversationId]: [...(n[ev.conversationId] ?? []), ev.message],
          }));
          break;
        case 'ended': {
          endedRuns.current.add(ev.runId);
          const rest = { ...p };
          delete rest[ev.conversationId];
          pending.current = rest;
          if (ev.reason === 'done') setLamp('ok');
          else if (ev.reason === 'error' && !ev.reachable) setLamp('down');
          void refreshList();
          void refreshInfo();
          if (selectedRef.current === ev.conversationId) {
            // 保存された正本で表示し直してから、生成中の表示を外す（ちらつかせない）
            void loadView(ev.conversationId).then(flush);
          } else flush();
          break;
        }
      }
    };
    return akari.onChatEvent(onEvent);
  }, [flush, loadView, refreshInfo, refreshList, schedule]);

  useEffect(() => {
    void refreshInfo();
    void refreshList();
    void refreshWorks();
    void refreshProjects();
    // 窓に戻ってきたときに読み直す（CLI で作った会話や、変えた接続先を出すため）。
    // 待機中に定期的に読むことはしない
    const onFocus = () => {
      void refreshInfo();
      void refreshList();
      void refreshWorks();
      void refreshProjects();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshInfo, refreshList, refreshWorks, refreshProjects]);

  // ---- 見た目の設定（テーマ・密度・文字の大きさ） ----
  useEffect(() => {
    const root = document.documentElement;
    const theme = info?.ui.theme ?? 'system';
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      root.dataset.theme = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme;
    };
    apply();
    root.dataset.density = info?.ui.density ?? 'comfortable';
    root.style.setProperty('--font-scale', String(info?.ui.fontScale ?? 1));
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [info]);

  const select = useCallback(
    (id: string | null, project: ProjectContextView | null = null) => {
      setScreen('chat');
      setNewChatProject(id === null ? project : null);
      newChatProjectRef.current = id === null ? project : null;
      setSelectedId(id);
      selectedRef.current = id;
      setSendError(null);
      setLoadError(null);
      setView(null);
      if (id !== null) void loadView(id);
    },
    [loadView],
  );

  const send = useCallback(
    async (text: string, attachments: AttachmentInput[] = []): Promise<boolean> => {
      setSending(true);
      setSendError(null);
      const newProject = selectedRef.current === null ? newChatProjectRef.current : null;
      const r = await akari.send({
        conversationId: selectedRef.current,
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(newProject ? { projectId: newProject.projectId } : {}),
      });
      setSending(false);
      if (!r.ok) {
        setSendError(r.error);
        return false;
      }
      if (selectedRef.current === null) {
        setSelectedId(r.value.conversationId);
        selectedRef.current = r.value.conversationId;
        setNewChatProject(null);
        void loadView(r.value.conversationId);
        if (newProject) void refreshProjects();
      }
      return true;
    },
    [loadView, refreshProjects],
  );

  // 会話（チャット・作業）をプロジェクトへ移す・外す
  const move = useCallback(
    async (conversationId: string, target: string | null): Promise<UiError | null> => {
      const r = await akari.moveConversation({ conversationId, projectId: target });
      if (!r.ok) return r.error;
      void refreshList();
      void refreshWorks();
      void refreshProjects();
      if (selectedRef.current === conversationId) void loadView(conversationId);
      return null;
    },
    [loadView, refreshList, refreshProjects, refreshWorks],
  );

  const createProject = useCallback(
    async (name: string): Promise<UiError | null> => {
      const r = await akari.createProject(name);
      if (!r.ok) return r.error;
      void refreshProjects();
      setProjectId(r.value.id);
      setScreen('project');
      return null;
    },
    [refreshProjects],
  );

  const openWork = useCallback((id: string | null, project: ProjectView | null = null) => {
    setWorkId(id);
    setNewWorkProject(
      id === null && project
        ? {
            id: project.id,
            workspace: project.workspace,
            permission: project.defaults.permission,
            context: project.context,
          }
        : null,
    );
    setScreen('work');
  }, []);

  // ---- メッセージへの操作（編集・再生成・「続ける」・枝の切り替え） ----
  const startFrom = useCallback(
    async (
      call: () => Promise<{ ok: true; value: unknown } | { ok: false; error: UiError }>,
    ): Promise<boolean> => {
      setSending(true);
      setSendError(null);
      const r = await call();
      setSending(false);
      if (!r.ok) {
        setSendError(r.error);
        return false;
      }
      return true;
    },
    [],
  );

  const actions = useMemo(() => {
    const id = () => selectedRef.current;
    return {
      onEdit: (messageId: string, text: string) => {
        const conversationId = id();
        if (conversationId === null) return Promise.resolve(false);
        return startFrom(() => akari.editMessage({ conversationId, messageId, text }));
      },
      onRegenerate: (messageId: string) => {
        const conversationId = id();
        if (conversationId !== null) {
          void startFrom(() => akari.regenerate({ conversationId, messageId }));
        }
      },
      onContinue: (messageId: string) => {
        const conversationId = id();
        if (conversationId !== null) {
          void startFrom(() => akari.continueMessage({ conversationId, messageId }));
        }
      },
      onSelectBranch: (messageId: string) => {
        const conversationId = id();
        if (conversationId === null) return;
        void akari.selectBranch({ conversationId, messageId }).then((r) => {
          if (selectedRef.current !== conversationId) return;
          if (r.ok) {
            loadSeq.current++; // 先に頼んだ読み込みの返事で戻さない
            setView(r.value);
            setSendError(null);
          } else setSendError(r.error);
        });
      },
    };
  }, [startFrom]);

  const trash = useCallback(
    async (id: string): Promise<UiError | null> => {
      const r = await akari.trashConversation(id);
      if (!r.ok) return r.error;
      if (selectedRef.current === id) select(null);
      void refreshList();
      if (queryRef.current.trim() !== '') void runSearch(queryRef.current);
      return null;
    },
    [refreshList, runSearch, select],
  );

  const currentRun = selectedId !== null ? (runs[selectedId] ?? null) : null;
  const stop = useCallback(() => {
    if (currentRun) void akari.stop(currentRun.runId);
  }, [currentRun]);

  // ---- キーボード（docs/spec/08-ui.md「キーボード」） ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      if (e.key === 'Escape' && currentRun && screen === 'chat') {
        e.preventDefault();
        stop();
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        select(null);
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSidebarOpen(true);
        // 閉じていたサイドバーが描かれてから入れる
        requestAnimationFrame(() => document.getElementById(SEARCH_INPUT_ID)?.focus());
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [currentRun, screen, select, stop]);

  const configProblems = info?.configProblems ?? [];

  return (
    <div className={`app ${sidebarOpen ? '' : 'sidebar-closed'}`}>
      {sidebarOpen ? (
        <Sidebar
          conversations={conversations}
          listError={listError}
          selectedId={selectedId}
          info={info}
          lamp={lamp}
          search={search}
          onQuery={onQuery}
          onNew={() => select(null)}
          onSelect={select}
          onTrash={trash}
          settingsOpen={screen === 'settings'}
          onSettings={(section) => {
            setSettingsSection(section);
            setScreen('settings');
          }}
          works={works}
          workOpen={screen === 'work'}
          selectedWorkId={workId}
          onNewWork={() => openWork(null)}
          onSelectWork={(id) => openWork(id)}
          projects={projects}
          selectedProjectId={screen === 'project' ? projectId : null}
          onNewProject={createProject}
          onSelectProject={(id) => {
            setProjectId(id);
            setScreen('project');
          }}
          onMove={move}
        />
      ) : null}
      <div className="main">
        <button
          type="button"
          className="btn-ghost btn-icon sidebar-toggle"
          aria-label={sidebarOpen ? 'サイドバーを閉じる' : 'サイドバーを開く'}
          aria-expanded={sidebarOpen}
          title={`${sidebarOpen ? 'サイドバーを閉じる' : 'サイドバーを開く'}（${isMac ? '⌘' : 'Ctrl+'}B）`}
          onClick={() => setSidebarOpen((o) => !o)}
        >
          <SidebarIcon />
        </button>
        {infoError ? (
          <div className="app-banner">
            <Banner kind="error" error={infoError} />
          </div>
        ) : null}
        {configProblems.length > 0 && configNoticeOpen ? (
          <div className="app-banner">
            <Banner
              kind="warn"
              error={{
                message: `設定に問題があります（${configProblems.length}件）。問題のある項目は既定の値で動いています。`,
                detail: configProblems.join('\n'),
              }}
            />
            <button
              type="button"
              className="btn-ghost btn-small"
              onClick={() => setConfigNoticeOpen(false)}
            >
              閉じる
            </button>
          </div>
        ) : null}
        {screen === 'settings' ? (
          <Settings
            section={settingsSection}
            version={info?.version ?? null}
            onSection={setSettingsSection}
            onClose={() => setScreen(lastMain.current)}
            onConversationsChanged={() => {
              void refreshList();
              void refreshWorks();
              void refreshProjects();
            }}
            onChanged={(v) => {
              // 見た目はその場で反映し、接続先の表示は読み直す
              setInfo((i) => (i ? { ...i, ui: v.ui } : i));
              void refreshInfo();
            }}
          />
        ) : screen === 'project' && projectId !== null ? (
          <ProjectScreen
            key={projectId}
            projectId={projectId}
            onChanged={() => {
              void refreshProjects();
              void refreshList();
              void refreshWorks();
            }}
            onOpenChat={(id) => select(id)}
            onOpenWork={(id) => openWork(id)}
            onNewChat={(p) => select(null, p.context)}
            onNewWork={(p) => openWork(null, p)}
            onTrashed={() => {
              setProjectId(null);
              select(null);
              void refreshProjects();
              void refreshList();
              void refreshWorks();
            }}
          />
        ) : screen === 'work' ? (
          <WorkScreen
            workId={workId}
            newProject={newWorkProject}
            endpointProblem={info?.endpointProblem ?? null}
            onStarted={(id) => {
              setWorkId(id);
              setNewWorkProject(null);
              void refreshWorks();
              void refreshProjects();
            }}
            onOpenEndpointSettings={() => {
              setSettingsSection('endpoints');
              setScreen('settings');
            }}
          />
        ) : (
          <ChatView
            conversationId={selectedId}
            view={view}
            loadError={loadError}
            run={currentRun}
            notices={selectedId !== null ? (notices[selectedId] ?? []) : []}
            sendError={sendError}
            endpointProblem={info?.endpointProblem ?? null}
            sending={sending}
            onSend={send}
            onStop={stop}
            onOpenEndpointSettings={() => {
              setSettingsSection('endpoints');
              setScreen('settings');
            }}
            actions={{ ...actions, busy: currentRun !== null || sending }}
            newProject={newChatProject}
          />
        )}
      </div>
    </div>
  );
}
