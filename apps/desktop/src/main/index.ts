import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  protocol,
  session,
  shell,
  type IpcMainInvokeEvent,
  type WebContents,
} from 'electron';
import { akariHome, createLogger, housekeeping, loadConfig, type Logger } from '@akari/core';
import {
  CHANNELS,
  type ChatEvent,
  type MessageRequest,
  type Result,
  type SendRequest,
  type AttachmentInput,
  type WorkDecision,
  type WorkPermission,
  type WorkPush,
  type ApplyRequest,
  type FileRef,
  type WorkAttachmentInput,
  type ProjectInput,
  type LogLevelSetting,
} from '../shared/api.js';
import { ChatService, toUiError, UserFacingError } from './chat.js';
import { WorkService } from './work.js';
import { CodeService } from './code.js';
import { ProjectService } from './projects.js';
import { CliInstaller } from './cli-install.js';
import {
  SettingsService,
  asAppearance,
  asEndpointInput,
  asModelListRequest,
  asProbeRequest,
} from './settings.js';
import {
  ToolSettings,
  asMcpAdd,
  asMcpConsent,
  asMcpPreviewRequest,
  asMcpUpdate,
  asMemoryInput,
  asWebInput,
  asWebUpdate,
} from './settings-tools.js';
import {
  APP_ENTRY,
  APP_SCHEME,
  CONTENT_SECURITY_POLICY,
  contentTypeOf,
  isAllowedExternalUrl,
  isAppUrl,
  resolveAppFile,
} from './urls.js';

/**
 * デスクトップのメインプロセス。core を持つのはここだけ（docs/spec/01-architecture.md）。
 * 安全の設定は docs/spec/09-security.md「Electron の設定」。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_DIR = path.resolve(here, '../renderer');
const PRELOAD = path.resolve(here, '../preload/index.cjs');
const MAX_COPY_LENGTH = 10_000_000;

// Akari の置き場（~/.akari、AKARI_HOME で変更可）の下に、Chromium の保存物もまとめる
const root = akariHome();
app.setPath('userData', path.join(root, 'desktop'));
app.setName('Akari');
// すべての画面を閉じ込め（sandbox）で動かす。--no-sandbox を明示したとき（root で動かす試験の環境）だけは
// Chromium の OS 側の閉じ込めを外す。その場合も窓ごとの sandbox: true（画面に Node が無いこと）は効いている
if (!app.commandLine.hasSwitch('no-sandbox')) app.enableSandbox();

// 綴りの確認は使わない。Chromium は起動するとすぐ綴りの辞書を外（Google のサーバ）から取りに行くため、
// 会話の場が作られた時点で、確認を切り、辞書の言語を空にする（切るだけでは取りに行くことを確かめた）
app.on('session-created', (ses) => {
  ses.setSpellCheckerEnabled(false);
  ses.setSpellCheckerLanguages([]);
});

// akari://app/ を、通常の Web と同じ扱い（同一オリジンの判定・CSP の 'self'）にする
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// 2つ目を起動したら、1つ目の窓を前に出して終わる（同じ会話へ2つのプロセスが書かないように）
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

let mainWindow: BrowserWindow | null = null;

/**
 * バージョンとコミット（例: 0.1.0 (4ba4e8b45021)）。配布物では tools/dist.mjs が dist/build-info.json を書く。
 * ソースから動かしたときは「dev」。
 */
async function versionLabel(): Promise<string> {
  const commit = await fs
    .readFile(new URL('../build-info.json', import.meta.url), 'utf8')
    .then((t) => String((JSON.parse(t) as { commit?: unknown }).commit ?? 'dev'))
    .catch(() => 'dev');
  return `${app.getVersion()} (${commit})`;
}

async function main(): Promise<void> {
  const version = await versionLabel();
  const { config } = await loadConfig(root).catch(() => ({ config: null }));
  const logger = createLogger({ level: config?.logging.level ?? 'info', dir: `${root}/logs` });
  await logger.prune(config?.logging.retainDays ?? 14).catch(() => 0);
  logger.info('desktop.start', { version, electron: process.versions.electron });
  // 30日を過ぎたゴミ箱と、古い変更前のバックアップを消す（起動を待たせない）
  void housekeeping(root).then((r) => logger.info('desktop.housekeeping', r));

  const chat = new ChatService({
    root,
    logger,
    emit: (event: ChatEvent) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(CHANNELS.chatEvent, event);
      }
    },
  });

  const work = new WorkService({
    root,
    logger,
    emit: (push: WorkPush) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(CHANNELS.workEvent, push);
      }
    },
    pickModel: (endpoint, listModels) => chat.pickModel(endpoint, listModels),
  });

  const settings = new SettingsService({
    root,
    logger,
    version,
    onEndpointChanged: (id) => chat.forgetEndpoint(id),
    onAppearanceChanged: (ui) => {
      nativeTheme.themeSource = ui.theme;
    },
  });

  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on('web-contents-created', (_e, contents) => hardenContents(contents, logger));

  // 終わる前に、走っている生成を止めて「停止」として記録し終える
  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting || chat.runningCount + work.runningCount === 0) return;
    e.preventDefault();
    quitting = true;
    logger.info('desktop.quit.stopping', { chat: chat.runningCount, work: work.runningCount });
    void Promise.all([chat.stopAll(3000), work.stopAll(3000)]).finally(() => {
      logger.info('desktop.quit.stopped', { chat: chat.runningCount, work: work.runningCount });
      app.quit();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  await app.whenReady();
  restrictSession(logger);
  registerAppProtocol(logger);
  const projects = new ProjectService({
    root,
    logger,
    isBusy: (id) => chat.isRunning(id) || work.isBusy(id),
  });
  registerIpc(
    chat,
    work,
    new CodeService(root),
    projects,
    settings,
    new ToolSettings(root, logger),
    new CliInstaller({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, logger }),
    logger,
    version,
  );
  mainWindow = createWindow(config?.ui.theme ?? 'system');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow(config?.ui.theme ?? 'system');
    }
  });
}

function createWindow(theme: 'light' | 'dark' | 'system'): BrowserWindow {
  nativeTheme.themeSource = theme;
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'Akari',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#131A1E' : '#F2F8FB',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      navigateOnDragDrop: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  void win.loadURL(APP_ENTRY);
  return win;
}

/** 画面の移動・新しい窓・埋め込みをすべて拒む。外部リンクは既定のブラウザへ渡す。 */
function hardenContents(contents: WebContents, logger: Logger): void {
  contents.on('will-navigate', (e, url) => {
    e.preventDefault();
    logger.warn('desktop.navigate.blocked', { url: url.slice(0, 200) });
  });
  contents.on('will-redirect', (e) => e.preventDefault());
  contents.on('will-attach-webview', (e) => e.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

/** 画面からの外部への通信を、通信の層でも止める（CSP と二重に）。 */
function restrictSession(logger: Logger): void {
  const ses = session.defaultSession;
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const allowed = details.url.startsWith(`${APP_SCHEME}:`) || details.url.startsWith('devtools:');
    if (!allowed) logger.warn('desktop.request.blocked', { url: details.url.slice(0, 200) });
    callback({ cancel: !allowed });
  });
  // カメラ・マイク・通知・位置などの許可は一切出さない
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
}

/** akari://app/ から、書き出した画面のファイルだけを配る。 */
function registerAppProtocol(logger: Logger): void {
  protocol.handle(APP_SCHEME, async (request) => {
    if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });
    const file = resolveAppFile(RENDERER_DIR, request.url);
    const type = file ? contentTypeOf(file) : null;
    if (!file || !type) return new Response('Not Found', { status: 404 });
    try {
      const body = await fs.readFile(file);
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': type,
          'Content-Security-Policy': CONTENT_SECURITY_POLICY,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      logger.warn('desktop.protocol.missing', { file, error: String(err) });
      return new Response('Not Found', { status: 404 });
    }
  });
}

/**
 * 画面から呼べる関数。チャンネルは CHANNELS の一覧だけ。
 * 送り主が自分の画面（akari://app/）でなければ断る。引数は信用せず、ここで形を確かめる。
 */
function registerIpc(
  chat: ChatService,
  work: WorkService,
  code: CodeService,
  projects: ProjectService,
  settings: SettingsService,
  tools: ToolSettings,
  cli: CliInstaller,
  logger: Logger,
  version: string,
): void {
  const handle = <T>(
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<T> | T,
  ) => {
    ipcMain.handle(channel, async (event, ...args): Promise<Result<T>> => {
      if (!isAppUrl(event.senderFrame?.url)) {
        logger.warn('desktop.ipc.rejected', { channel, url: event.senderFrame?.url ?? '' });
        return { ok: false, error: { message: '許可されていない呼び出しです。' } };
      }
      try {
        return { ok: true, value: await fn(event, ...args) };
      } catch (err) {
        const error = toUiError(err);
        logger.warn('desktop.ipc.failed', { channel, message: error.message });
        return { ok: false, error };
      }
    });
  };

  handle(CHANNELS.info, () => chat.info(version));
  handle(CHANNELS.listConversations, () => chat.list());
  handle(CHANNELS.openConversation, (_e, id) => chat.open(asString(id, 64)));
  handle(CHANNELS.send, (_e, raw) => chat.send(asSendRequest(raw)));
  handle(CHANNELS.edit, (_e, raw) => {
    const r = asMessageRequest(raw);
    return chat.edit({ ...r, text: asString((raw as Record<string, unknown>).text, 1_000_000) });
  });
  handle(CHANNELS.regenerate, (_e, raw) => chat.regenerate(asMessageRequest(raw)));
  handle(CHANNELS.continueMessage, (_e, raw) => chat.continue(asMessageRequest(raw)));
  handle(CHANNELS.selectBranch, (_e, raw) => chat.selectBranch(asMessageRequest(raw)));
  handle(CHANNELS.searchConversations, (_e, q) => chat.search(asString(q, 1000)));
  handle(CHANNELS.trashConversation, async (_e, id) => {
    await chat.trash(asString(id, 64));
    return null;
  });
  // ゴミ箱には会話とプロジェクトの両方が入る（07-data.md「プロジェクトのゴミ箱」）
  const trashList = async () =>
    [...(await chat.listTrash()), ...(await projects.listTrash())].sort((a, b) =>
      (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''),
    );
  handle(CHANNELS.listTrash, trashList);
  handle(CHANNELS.restoreConversation, async (_e, id) => {
    await chat.restore(asString(id, 64));
    return trashList();
  });
  handle(CHANNELS.restoreProject, async (_e, id) => {
    await projects.restore(asString(id, 64));
    return trashList();
  });
  handle(CHANNELS.emptyTrash, async (_e, confirm) => {
    const r = await chat.emptyTrash(asString(confirm, 16));
    return { removed: r.removed + (await projects.emptyTrash()) };
  });
  // プロジェクト（06-work-and-code.md「P8c」）
  handle(CHANNELS.listProjects, () => projects.list());
  handle(CHANNELS.openProject, (_e, id) => projects.open(asString(id, 64)));
  handle(CHANNELS.createProject, (_e, name) => projects.create(asString(name, 1000)));
  handle(CHANNELS.updateProject, (_e, raw) => {
    const r = asRecord(raw);
    return projects.update(asString(r.id, 64), asProjectInput(r.input));
  });
  handle(CHANNELS.addProjectFile, (_e, raw) => {
    const r = asRecord(raw);
    return projects.addFile(asString(r.id, 64), asAttachment(r.file));
  });
  handle(CHANNELS.removeProjectFile, (_e, raw) => {
    const r = asRecord(raw);
    return projects.removeFile(asString(r.id, 64), asString(r.fileId, 64));
  });
  handle(CHANNELS.setProjectFileIncluded, (_e, raw) => {
    const r = asRecord(raw);
    if (typeof r.include !== 'boolean') throw new Error('引数の形が正しくありません。');
    return projects.setIncluded(asString(r.id, 64), asString(r.fileId, 64), r.include);
  });
  handle(CHANNELS.readProjectFile, (_e, raw) => {
    const r = asRecord(raw);
    return projects.readFile(asString(r.id, 64), asString(r.fileId, 64));
  });
  handle(CHANNELS.trashProject, async (_e, id) => {
    await projects.trash(asString(id, 64));
    return null;
  });
  handle(CHANNELS.projectContext, (_e, id) => projects.context(asString(id, 64)));
  handle(CHANNELS.moveConversation, async (_e, raw) => {
    const r = asRecord(raw);
    await projects.move(
      asString(r.conversationId, 64),
      r.projectId === null ? null : asString(r.projectId, 64),
    );
    return null;
  });
  handle(CHANNELS.checkAttachment, (_e, raw) => chat.checkAttachment(asAttachment(raw)));
  handle(CHANNELS.readAttachment, (_e, raw) => {
    if (typeof raw !== 'object' || raw === null) throw new Error('引数の形が正しくありません。');
    const r = raw as Record<string, unknown>;
    return chat.readAttachment({
      conversationId: asString(r.conversationId, 64),
      dataRef: asString(r.dataRef, 200),
    });
  });
  // 作業（エージェント実行。11-roadmap.md「P8 の設計」）
  handle(CHANNELS.listWork, () => work.list());
  handle(CHANNELS.openWork, (_e, id) => work.open(asString(id, 64)));
  handle(CHANNELS.recentFolders, () => work.recentFolders());
  handle(CHANNELS.checkFolder, (_e, dir) => work.checkFolder(asString(dir, 4096)));
  handle(CHANNELS.pickFolder, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: '作業フォルダを選ぶ',
      properties: ['openDirectory' as const],
    };
    const picked = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);
    const dir = picked.filePaths[0];
    if (picked.canceled || !dir) return null;
    return work.checkFolder(dir);
  });
  handle(CHANNELS.startWork, (_e, raw) => {
    const r = asRecord(raw);
    return work.start({
      workspace: asString(r.workspace, 4096),
      permission: asString(r.permission, 16) as WorkPermission,
      prompt: asString(r.prompt, 100_000),
      ...asWorkAttachments(r.attachments),
      ...(typeof r.projectId === 'string' ? { projectId: asString(r.projectId, 64) } : {}),
    });
  });
  handle(CHANNELS.continueWork, (_e, raw) => {
    const r = asRecord(raw);
    return work.continue({
      workId: asString(r.workId, 64),
      permission: asString(r.permission, 16) as WorkPermission,
      prompt: asString(r.prompt, 100_000),
      ...asWorkAttachments(r.attachments),
    });
  });
  handle(CHANNELS.approveWork, (_e, raw) => {
    const r = asRecord(raw);
    work.approve({
      workId: asString(r.workId, 64),
      callId: asString(r.callId, 200),
      decision: asString(r.decision, 16) as WorkDecision,
      ...(r.feedback === undefined ? {} : { feedback: asString(r.feedback, 2000) }),
    });
    return null;
  });
  handle(CHANNELS.stopWork, (_e, id) => {
    work.stop(asString(id, 64));
    return null;
  });
  handle(CHANNELS.undoWork, (_e, raw) => {
    const r = asRecord(raw);
    return work.undo({ workId: asString(r.workId, 64), runId: asString(r.runId, 64) });
  });
  handle(CHANNELS.diffWork, (_e, raw) => {
    const r = asRecord(raw);
    return work.diff({ workId: asString(r.workId, 64), runId: asString(r.runId, 64) });
  });
  // Code の画面（11-roadmap.md「P8b」）
  handle(CHANNELS.previewApply, (_e, raw) => work.previewApply(asApplyRequest(raw)));
  handle(CHANNELS.applyCode, (_e, raw) => {
    const r = asRecord(raw);
    return work.apply({
      ...asApplyRequest(raw),
      expected: r.expected === null ? null : asString(r.expected, 200),
    });
  });
  handle(CHANNELS.listCodeFiles, (_e, dir) => code.files(asString(dir, 4096)));
  handle(CHANNELS.codeDiff, (_e, dir) => code.diff(asString(dir, 4096)));
  handle(CHANNELS.readCodeFile, (_e, raw) => code.read(asFileRef(raw)));
  handle(CHANNELS.checkWorkFile, (_e, raw) => code.checkFile(asFileRef(raw)));
  handle(CHANNELS.stop, (_e, runId) => {
    chat.stop(asString(runId, 64));
    return null;
  });
  handle(CHANNELS.openExternal, async (_e, url) => {
    if (!isAllowedExternalUrl(url)) {
      throw new Error('http / https / mailto 以外のリンクは開きません。');
    }
    await shell.openExternal(url);
    return null;
  });
  handle(CHANNELS.copyText, (_e, text) => {
    clipboard.writeText(asString(text, MAX_COPY_LENGTH));
    return null;
  });

  // ---- 設定画面 ----
  handle(CHANNELS.settings, () => settings.view());
  handle(CHANNELS.addEndpoint, (_e, raw) => settings.addEndpoint(asEndpointInput(raw, false)));
  handle(CHANNELS.updateEndpoint, (_e, raw) => {
    if (typeof raw !== 'object' || raw === null) throw new Error('引数の形が正しくありません。');
    const r = raw as Record<string, unknown>;
    return settings.updateEndpoint({
      id: asString(r.id, 64),
      input: asEndpointInput(r.input, true),
    });
  });
  handle(CHANNELS.removeEndpoint, (_e, id) => settings.removeEndpoint(asString(id, 64)));
  handle(CHANNELS.useEndpoint, (_e, id) => settings.useEndpoint(asString(id, 64)));
  handle(CHANNELS.listModels, (_e, raw) => settings.listModels(asModelListRequest(raw)));
  handle(CHANNELS.probeEndpoint, (_e, raw) => settings.probe(asProbeRequest(raw)));
  handle(CHANNELS.setAppearance, (_e, raw) => settings.setAppearance(asAppearance(raw)));
  handle(CHANNELS.cliStatus, () => cli.status());
  handle(CHANNELS.installCli, () => cli.install());
  handle(CHANNELS.uninstallCli, () => cli.uninstall());
  handle(CHANNELS.setLogLevel, (_e, level) => {
    const v = asString(level, 16);
    if (!['error', 'warn', 'info', 'debug', 'trace'].includes(v)) {
      throw new Error('引数の形が正しくありません。');
    }
    return settings.setLogLevel(v as LogLevelSetting);
  });
  // MCP・Web・記憶（P7c-2）。変えたら設定全体を返す
  const then = (p: Promise<void>) => p.then(() => settings.view());
  handle(CHANNELS.mcpPreview, (_e, raw) => tools.mcpPreview(asMcpPreviewRequest(raw)));
  handle(CHANNELS.mcpAdd, (_e, raw) => then(tools.mcpAdd(asMcpAdd(raw))));
  handle(CHANNELS.mcpConsent, (_e, raw) => then(tools.mcpConsent(asMcpConsent(raw))));
  handle(CHANNELS.mcpUpdate, (_e, raw) => then(tools.mcpUpdate(asMcpUpdate(raw))));
  handle(CHANNELS.mcpRemove, (_e, id) => then(tools.mcpRemove(asString(id, 64))));
  handle(CHANNELS.mcpCheck, (_e, id) => tools.mcpCheck(asString(id, 64)));
  handle(CHANNELS.webPreview, (_e, raw) => tools.webPreview(asWebInput(raw)));
  handle(CHANNELS.webUpdate, (_e, raw) => then(tools.webUpdate(asWebUpdate(raw))));
  handle(CHANNELS.webCheck, () => tools.webCheck());
  handle(CHANNELS.memoryUpdate, (_e, raw) => then(tools.memoryUpdate(asMemoryInput(raw))));
  handle(CHANNELS.builtinStatus, () => tools.builtinStatus());
  handle(CHANNELS.exportDiagnostics, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const options = {
      title: '診断を書き出す',
      defaultPath: path.join(app.getPath('documents'), `akari-diagnostics-${stamp}.txt`),
      filters: [{ name: 'テキスト', extensions: ['txt'] }],
    };
    const picked = win
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options);
    if (picked.canceled || !picked.filePath) return null;
    return settings.exportDiagnostics(picked.filePath, {
      Electron: process.versions.electron ?? '-',
      Chromium: process.versions.chrome ?? '-',
    });
  });
}

function asRecord(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new Error('引数の形が正しくありません。');
  return v as Record<string, unknown>;
}

function asString(v: unknown, max: number): string {
  if (typeof v !== 'string' || v.length > max) throw new Error('引数の形が正しくありません。');
  return v;
}

function asMessageRequest(raw: unknown): MessageRequest {
  if (typeof raw !== 'object' || raw === null) throw new Error('引数の形が正しくありません。');
  const r = raw as Record<string, unknown>;
  return {
    conversationId: asString(r.conversationId, 64),
    messageId: asString(r.messageId, 64),
  };
}

function asSendRequest(raw: unknown): SendRequest {
  if (typeof raw !== 'object' || raw === null) throw new Error('引数の形が正しくありません。');
  const r = raw as Record<string, unknown>;
  const conversationId = r.conversationId === null ? null : asString(r.conversationId, 64);
  const text = asString(r.text, 1_000_000);
  const projectId = typeof r.projectId === 'string' ? asString(r.projectId, 64) : null;
  if (r.attachments === undefined) return { conversationId, text, projectId };
  if (!Array.isArray(r.attachments)) throw new Error('引数の形が正しくありません。');
  // 設定で許せる最大を超えるものは、形の段階で断る（設定どおりの上限は chat.ts で確かめる）
  if (r.attachments.length > IPC_MAX_ATTACHMENTS) {
    throw new UserFacingError({
      message: `添付は1つの発言に ${IPC_MAX_ATTACHMENTS} 個までです。`,
    });
  }
  return { conversationId, text, projectId, attachments: r.attachments.map(asAttachment) };
}

function asProjectInput(raw: unknown): ProjectInput {
  const r = asRecord(raw);
  const d = asRecord(r.defaults);
  const optional = (v: unknown, max: number) => (v === null ? null : asString(v, max));
  const permission = optional(d.permission, 16);
  if (permission !== null && !['ask', 'autoEdit', 'full'].includes(permission)) {
    throw new Error('引数の形が正しくありません。');
  }
  return {
    name: asString(r.name, 1000),
    description: asString(r.description, 10_000),
    instructions: asString(r.instructions, 200_000),
    workspace: optional(r.workspace, 4096),
    defaults: {
      endpointId: optional(d.endpointId, 64),
      model: optional(d.model, 500),
      permission: permission as WorkPermission | null,
    },
  };
}

function asFileRef(raw: unknown): FileRef {
  const r = asRecord(raw);
  return { workspace: asString(r.workspace, 4096), path: asString(r.path, 4096) };
}

function asApplyRequest(raw: unknown): ApplyRequest {
  const r = asRecord(raw);
  return {
    workId: asString(r.workId, 64),
    runId: asString(r.runId, 64),
    path: asString(r.path, 4096),
    content: asString(r.content, 4 * 1024 * 1024),
  };
}

/** 作業に付けるファイル。作業フォルダのものはパス、外から付けたものは中身。 */
function asWorkAttachments(raw: unknown): { attachments?: WorkAttachmentInput[] } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) throw new Error('引数の形が正しくありません。');
  if (raw.length > IPC_MAX_ATTACHMENTS) {
    throw new UserFacingError({ message: `添付は1回に ${IPC_MAX_ATTACHMENTS} 個までです。` });
  }
  return {
    attachments: raw.map((a): WorkAttachmentInput => {
      const r = asRecord(a);
      if (r.kind === 'workspace') return { kind: 'workspace', path: asString(r.path, 4096) };
      if (r.kind === 'data') {
        const { name, data } = asAttachment(r);
        return { kind: 'data', name, data };
      }
      throw new Error('引数の形が正しくありません。');
    }),
  };
}

/** 設定（attachments）で許せる最大。これを超えるものは、設定に関係なく受け取らない。 */
const IPC_MAX_ATTACHMENTS = 50;
const IPC_MAX_BYTES = 100 * 1024 * 1024;

/** 添付1つ。中身は Uint8Array（構造化複製で届く）。設定どおりの大きさは core で確かめる。 */
function asAttachment(raw: unknown): AttachmentInput {
  if (typeof raw !== 'object' || raw === null) throw new Error('引数の形が正しくありません。');
  const r = raw as Record<string, unknown>;
  if (!(r.data instanceof Uint8Array)) throw new Error('引数の形が正しくありません。');
  if (r.data.length > IPC_MAX_BYTES) {
    throw new UserFacingError({
      message: `「${String(r.name).slice(0, 100)}」は大きすぎます（1つ 100MB まで）。`,
    });
  }
  return { name: asString(r.name, 1000), data: r.data };
}
