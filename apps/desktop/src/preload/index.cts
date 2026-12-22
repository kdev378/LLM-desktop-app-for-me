import electron = require('electron');
import type {
  AkariApi,
  ChatEvent,
  EndpointInput,
  KeyInput,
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
  chatEvent: 'akari:chat-event',
  settings: 'akari:settings:get',
  addEndpoint: 'akari:settings:endpoint-add',
  updateEndpoint: 'akari:settings:endpoint-update',
  removeEndpoint: 'akari:settings:endpoint-remove',
  useEndpoint: 'akari:settings:endpoint-use',
  listModels: 'akari:settings:models',
  probeEndpoint: 'akari:settings:probe',
  setAppearance: 'akari:settings:appearance',
  exportDiagnostics: 'akari:settings:export-diagnostics',
};

const { contextBridge, ipcRenderer } = electron;

// 渡す項目を決めて写す（画面から余計なものを渡さない）
const keyInput = (k: KeyInput): KeyInput =>
  k.mode === 'save'
    ? { mode: 'save', value: k.value }
    : k.mode === 'env'
      ? { mode: 'env', varName: k.varName }
      : { mode: k.mode };
const endpointInput = (i: EndpointInput): EndpointInput => ({
  name: i.name,
  baseUrl: i.baseUrl,
  defaultModel: i.defaultModel,
  timeoutSec: i.timeoutSec,
  key: keyInput(i.key),
});

const api: AkariApi = {
  info: () => ipcRenderer.invoke(CH.info),
  listConversations: () => ipcRenderer.invoke(CH.listConversations),
  openConversation: (id) => ipcRenderer.invoke(CH.openConversation, id),
  send: (req) =>
    ipcRenderer.invoke(CH.send, { conversationId: req.conversationId, text: req.text }),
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
  setAppearance: (patch) =>
    ipcRenderer.invoke(CH.setAppearance, {
      theme: patch.theme,
      density: patch.density,
      fontScale: patch.fontScale,
    }),
  exportDiagnostics: () => ipcRenderer.invoke(CH.exportDiagnostics),
  onChatEvent: (listener) => {
    const wrapped = (_e: electron.IpcRendererEvent, event: ChatEvent) => listener(event);
    ipcRenderer.on(CH.chatEvent, wrapped);
    return () => {
      ipcRenderer.removeListener(CH.chatEvent, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('akari', Object.freeze(api));
