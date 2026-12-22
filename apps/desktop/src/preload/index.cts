import electron = require('electron');
import type { AkariApi, ChatEvent, CHANNELS as ChannelList } from '../shared/api.js';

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
};

const { contextBridge, ipcRenderer } = electron;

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
  onChatEvent: (listener) => {
    const wrapped = (_e: electron.IpcRendererEvent, event: ChatEvent) => listener(event);
    ipcRenderer.on(CH.chatEvent, wrapped);
    return () => {
      ipcRenderer.removeListener(CH.chatEvent, wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('akari', Object.freeze(api));
