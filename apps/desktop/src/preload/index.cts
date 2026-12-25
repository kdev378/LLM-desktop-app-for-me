import electron = require('electron');
import type {
  AkariApi,
  ChatEvent,
  WorkPush,
  WorkAttachmentInput,
  EndpointInput,
  KeyInput,
  McpInput,
  WebInput,
  CHANNELS as ChannelList,
} from '../shared/api.js';

/**
 * 画面へ渡す細い橋。決められた関数だけを window.akari に置く。
 * ipcRenderer そのものは渡さない（docs/spec/09-security.md）。
 *
 * 閉じ込め（sandbox）の中の preload は、electron 以外のファイルを読み込めない。
 * そのためチャンネル名は shared/api.ts の CHANNELS を書き写し、型で一致を確かめる。
 */
const CH: typeof ChannelList = {
  info: 'akari:info',
  listConversations: 'akari:conversations:list',
  openConversation: 'akari:conversations:open',
  send: 'akari:chat:send',
  stop: 'akari:chat:stop',
  edit: 'akari:chat:edit',
  regenerate: 'akari:chat:regenerate',
  continueMessage: 'akari:chat:continue',
  selectBranch: 'akari:conversations:select-branch',
  openExternal: 'akari:open-external',
  copyText: 'akari:copy-text',
  searchConversations: 'akari:conversations:search',
  trashConversation: 'akari:conversations:trash',
  listTrash: 'akari:trash:list',
  restoreConversation: 'akari:trash:restore',
  emptyTrash: 'akari:trash:empty',
  checkAttachment: 'akari:attachments:check',
  readAttachment: 'akari:attachments:read',
  chatEvent: 'akari:chat-event',
  settings: 'akari:settings:get',
  addEndpoint: 'akari:settings:endpoint-add',
  updateEndpoint: 'akari:settings:endpoint-update',
  removeEndpoint: 'akari:settings:endpoint-remove',
  useEndpoint: 'akari:settings:endpoint-use',
  listModels: 'akari:settings:models',
  probeEndpoint: 'akari:settings:probe',
  setAppearance: 'akari:settings:appearance',
  setLogLevel: 'akari:settings:log-level',
  cliStatus: 'akari:cli:status',
  installCli: 'akari:cli:install',
  uninstallCli: 'akari:cli:uninstall',
  exportDiagnostics: 'akari:settings:export-diagnostics',
  mcpPreview: 'akari:settings:mcp-preview',
  mcpAdd: 'akari:settings:mcp-add',
  mcpConsent: 'akari:settings:mcp-consent',
  mcpUpdate: 'akari:settings:mcp-update',
  mcpRemove: 'akari:settings:mcp-remove',
  mcpCheck: 'akari:settings:mcp-check',
  webPreview: 'akari:settings:web-preview',
  webUpdate: 'akari:settings:web-update',
  webCheck: 'akari:settings:web-check',
  memoryUpdate: 'akari:settings:memory-update',
  builtinStatus: 'akari:settings:builtin-status',
  listWork: 'akari:work:list',
  openWork: 'akari:work:open',
  recentFolders: 'akari:work:recent-folders',
  pickFolder: 'akari:work:pick-folder',
  checkFolder: 'akari:work:check-folder',
  startWork: 'akari:work:start',
  continueWork: 'akari:work:continue',
  approveWork: 'akari:work:approve',
  stopWork: 'akari:work:stop',
  undoWork: 'akari:work:undo',
  diffWork: 'akari:work:diff',
  previewApply: 'akari:work:preview-apply',
  applyCode: 'akari:work:apply',
  listCodeFiles: 'akari:code:files',
  codeDiff: 'akari:code:diff',
  readCodeFile: 'akari:code:read',
  checkWorkFile: 'akari:code:check-file',
  restoreProject: 'akari:trash:restore-project',
  listProjects: 'akari:projects:list',
  openProject: 'akari:projects:open',
  createProject: 'akari:projects:create',
  updateProject: 'akari:projects:update',
  addProjectFile: 'akari:projects:file-add',
  removeProjectFile: 'akari:projects:file-remove',
  setProjectFileIncluded: 'akari:projects:file-include',
  readProjectFile: 'akari:projects:file-read',
  trashProject: 'akari:projects:trash',
  projectContext: 'akari:projects:context',
  moveConversation: 'akari:projects:move',
  workEvent: 'akari:work-event',
};

const { contextBridge, ipcRenderer } = electron;

// 渡す項目を決めて写す（画面から余計なものを渡さない）
const keyInput = (k: KeyInput): KeyInput =>
  k.mode === 'save'
    ? { mode: 'save', value: k.value }
    : k.mode === 'env'
      ? { mode: 'env', varName: k.varName }
      : { mode: k.mode };
const mcpInput = (i: McpInput): McpInput =>
  i.transport === 'stdio'
    ? {
        transport: 'stdio',
        name: i.name,
        command: i.command,
        args: Array.isArray(i.args) ? [...i.args] : i.args,
        trust: i.trust,
      }
    : { transport: 'http', name: i.name, url: i.url, bearerEnv: i.bearerEnv, trust: i.trust };
const webInput = (i: WebInput): WebInput => ({
  enabled: i.enabled,
  consent: i.consent,
  provider: i.provider,
  searxngUrl: i.searxngUrl,
  tavilyKey: keyInput(i.tavilyKey),
});
const endpointInput = (i: EndpointInput): EndpointInput => ({
  name: i.name,
  baseUrl: i.baseUrl,
  defaultModel: i.defaultModel,
  timeoutSec: i.timeoutSec,
  key: keyInput(i.key),
  vision: i.vision,
});

const api: AkariApi = {
  info: () => ipcRenderer.invoke(CH.info),
  listConversations: () => ipcRenderer.invoke(CH.listConversations),
  openConversation: (id) => ipcRenderer.invoke(CH.openConversation, id),
  searchConversations: (query) => ipcRenderer.invoke(CH.searchConversations, query),
  trashConversation: (id) => ipcRenderer.invoke(CH.trashConversation, id),
  listTrash: () => ipcRenderer.invoke(CH.listTrash),
  restoreConversation: (id) => ipcRenderer.invoke(CH.restoreConversation, id),
  emptyTrash: (confirm) => ipcRenderer.invoke(CH.emptyTrash, confirm),
  checkAttachment: (input) =>
    ipcRenderer.invoke(CH.checkAttachment, { name: input.name, data: input.data }),
  readAttachment: (ref) =>
    ipcRenderer.invoke(CH.readAttachment, {
      conversationId: ref.conversationId,
      dataRef: ref.dataRef,
    }),
  send: (req) =>
    ipcRenderer.invoke(CH.send, {
      conversationId: req.conversationId,
      text: req.text,
      ...(req.attachments
        ? { attachments: req.attachments.map((a) => ({ name: a.name, data: a.data })) }
        : {}),
      ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
    }),
  stop: (runId) => ipcRenderer.invoke(CH.stop, runId),
  // 渡す項目を決めて写す（画面から余計なものを渡さない）
  editMessage: (req) =>
    ipcRenderer.invoke(CH.edit, {
      conversationId: req.conversationId,
      messageId: req.messageId,
      text: req.text,
    }),
  regenerate: (req) =>
    ipcRenderer.invoke(CH.regenerate, {
      conversationId: req.conversationId,
      messageId: req.messageId,
    }),
  continueMessage: (req) =>
    ipcRenderer.invoke(CH.continueMessage, {
      conversationId: req.conversationId,
      messageId: req.messageId,
    }),
  selectBranch: (req) =>
    ipcRenderer.invoke(CH.selectBranch, {
      conversationId: req.conversationId,
      messageId: req.messageId,
    }),
  openExternal: (url) => ipcRenderer.invoke(CH.openExternal, url),
  copyText: (text) => ipcRenderer.invoke(CH.copyText, text),
  settings: () => ipcRenderer.invoke(CH.settings),
  addEndpoint: (input) => ipcRenderer.invoke(CH.addEndpoint, endpointInput(input)),
  updateEndpoint: (req) =>
    ipcRenderer.invoke(CH.updateEndpoint, { id: req.id, input: endpointInput(req.input) }),
  removeEndpoint: (id) => ipcRenderer.invoke(CH.removeEndpoint, id),
  useEndpoint: (id) => ipcRenderer.invoke(CH.useEndpoint, id),
  listModels: (req) =>
    ipcRenderer.invoke(CH.listModels, {
      baseUrl: req.baseUrl,
      key: keyInput(req.key),
      endpointId: req.endpointId,
    }),
  probeEndpoint: (req) => ipcRenderer.invoke(CH.probeEndpoint, { id: req.id, model: req.model }),
  setLogLevel: (level) => ipcRenderer.invoke(CH.setLogLevel, level),
  cliStatus: () => ipcRenderer.invoke(CH.cliStatus),
  installCli: () => ipcRenderer.invoke(CH.installCli),
  uninstallCli: () => ipcRenderer.invoke(CH.uninstallCli),
  setAppearance: (patch) =>
    ipcRenderer.invoke(CH.setAppearance, {
      theme: patch.theme,
      density: patch.density,
      fontScale: patch.fontScale,
    }),
  exportDiagnostics: () => ipcRenderer.invoke(CH.exportDiagnostics),
  mcpPreview: (req) =>
    ipcRenderer.invoke(
      CH.mcpPreview,
      'id' in req ? { id: req.id } : { input: mcpInput(req.input) },
    ),
  mcpAdd: (req) =>
    ipcRenderer.invoke(CH.mcpAdd, { input: mcpInput(req.input), fingerprint: req.fingerprint }),
  mcpConsent: (req) =>
    ipcRenderer.invoke(CH.mcpConsent, { id: req.id, fingerprint: req.fingerprint }),
  mcpUpdate: (req) =>
    ipcRenderer.invoke(CH.mcpUpdate, { id: req.id, enabled: req.enabled, trust: req.trust }),
  mcpRemove: (id) => ipcRenderer.invoke(CH.mcpRemove, id),
  mcpCheck: (id) => ipcRenderer.invoke(CH.mcpCheck, id),
  webPreview: (input) => ipcRenderer.invoke(CH.webPreview, webInput(input)),
  webUpdate: (req) =>
    ipcRenderer.invoke(CH.webUpdate, { input: webInput(req.input), agreedText: req.agreedText }),
  webCheck: () => ipcRenderer.invoke(CH.webCheck),
  memoryUpdate: (input) =>
    ipcRenderer.invoke(CH.memoryUpdate, {
      enabled: input.enabled,
      source: input.source,
      endpointId: input.endpointId,
      model: input.model,
    }),
  builtinStatus: () => ipcRenderer.invoke(CH.builtinStatus),
  listWork: () => ipcRenderer.invoke(CH.listWork),
  openWork: (id) => ipcRenderer.invoke(CH.openWork, id),
  recentFolders: () => ipcRenderer.invoke(CH.recentFolders),
  pickFolder: () => ipcRenderer.invoke(CH.pickFolder),
  checkFolder: (path) => ipcRenderer.invoke(CH.checkFolder, path),
  startWork: (req) =>
    ipcRenderer.invoke(CH.startWork, {
      workspace: req.workspace,
      permission: req.permission,
      prompt: req.prompt,
      ...(req.attachments ? { attachments: req.attachments.map(copyWorkAttachment) } : {}),
      ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
    }),
  continueWork: (req) =>
    ipcRenderer.invoke(CH.continueWork, {
      workId: req.workId,
      permission: req.permission,
      prompt: req.prompt,
      ...(req.attachments ? { attachments: req.attachments.map(copyWorkAttachment) } : {}),
    }),
  approveWork: (req) =>
    ipcRenderer.invoke(CH.approveWork, {
      workId: req.workId,
      callId: req.callId,
      decision: req.decision,
      feedback: req.feedback,
    }),
  stopWork: (workId) => ipcRenderer.invoke(CH.stopWork, workId),
  undoWork: (ref) => ipcRenderer.invoke(CH.undoWork, { workId: ref.workId, runId: ref.runId }),
  diffWork: (ref) => ipcRenderer.invoke(CH.diffWork, { workId: ref.workId, runId: ref.runId }),
  previewApply: (req) =>
    ipcRenderer.invoke(CH.previewApply, {
      workId: req.workId,
      runId: req.runId,
      path: req.path,
      content: req.content,
    }),
  applyCode: (req) =>
    ipcRenderer.invoke(CH.applyCode, {
      workId: req.workId,
      runId: req.runId,
      path: req.path,
      content: req.content,
      expected: req.expected,
    }),
  listCodeFiles: (workspace) => ipcRenderer.invoke(CH.listCodeFiles, workspace),
  codeDiff: (workspace) => ipcRenderer.invoke(CH.codeDiff, workspace),
  readCodeFile: (ref) =>
    ipcRenderer.invoke(CH.readCodeFile, { workspace: ref.workspace, path: ref.path }),
  checkWorkFile: (ref) =>
    ipcRenderer.invoke(CH.checkWorkFile, { workspace: ref.workspace, path: ref.path }),
  listProjects: () => ipcRenderer.invoke(CH.listProjects),
  openProject: (id) => ipcRenderer.invoke(CH.openProject, id),
  createProject: (name) => ipcRenderer.invoke(CH.createProject, name),
  updateProject: (req) =>
    ipcRenderer.invoke(CH.updateProject, {
      id: req.id,
      input: {
        name: req.input.name,
        description: req.input.description,
        instructions: req.input.instructions,
        workspace: req.input.workspace,
        defaults: {
          endpointId: req.input.defaults.endpointId,
          model: req.input.defaults.model,
          permission: req.input.defaults.permission,
        },
      },
    }),
  addProjectFile: (req) =>
    ipcRenderer.invoke(CH.addProjectFile, {
      id: req.id,
      file: { name: req.file.name, data: req.file.data },
    }),
  removeProjectFile: (ref) =>
    ipcRenderer.invoke(CH.removeProjectFile, { id: ref.id, fileId: ref.fileId }),
  setProjectFileIncluded: (req) =>
    ipcRenderer.invoke(CH.setProjectFileIncluded, {
      id: req.id,
      fileId: req.fileId,
      include: req.include,
    }),
  readProjectFile: (ref) =>
    ipcRenderer.invoke(CH.readProjectFile, { id: ref.id, fileId: ref.fileId }),
  trashProject: (id) => ipcRenderer.invoke(CH.trashProject, id),
  restoreProject: (id) => ipcRenderer.invoke(CH.restoreProject, id),
  projectContext: (id) => ipcRenderer.invoke(CH.projectContext, id),
  moveConversation: (req) =>
    ipcRenderer.invoke(CH.moveConversation, {
      conversationId: req.conversationId,
      projectId: req.projectId,
    }),
  onWorkEvent: (listener) => {
    const wrapped = (_e: electron.IpcRendererEvent, push: WorkPush) => listener(push);
    ipcRenderer.on(CH.workEvent, wrapped);
    return () => {
      ipcRenderer.removeListener(CH.workEvent, wrapped);
    };
  },
  onChatEvent: (listener) => {
    const wrapped = (_e: electron.IpcRendererEvent, event: ChatEvent) => listener(event);
    ipcRenderer.on(CH.chatEvent, wrapped);
    return () => {
      ipcRenderer.removeListener(CH.chatEvent, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('akari', Object.freeze(api));

function copyWorkAttachment(a: WorkAttachmentInput): WorkAttachmentInput {
  return a.kind === 'workspace'
    ? { kind: 'workspace', path: a.path }
    : { kind: 'data', name: a.name, data: a.data };
}
