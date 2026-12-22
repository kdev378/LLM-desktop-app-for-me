import type { AkariApi } from '../shared/api';

declare global {
  interface Window {
    /** preload が置く橋。これ以外の手段でメインへは届かない。 */
    readonly akari: AkariApi;
  }
}

export const akari: AkariApi = window.akari;

/** 下書きは会話ごとにこの端末へ残す。保存できない環境でも画面は動くようにする。 */
export const drafts = {
  key(conversationId: string | null): string {
    return `akari.draft.${conversationId ?? 'new'}`;
  },
  load(conversationId: string | null): string {
    try {
      return localStorage.getItem(this.key(conversationId)) ?? '';
    } catch {
      return '';
    }
  },
  save(conversationId: string | null, text: string): void {
    try {
      if (text === '') localStorage.removeItem(this.key(conversationId));
      else localStorage.setItem(this.key(conversationId), text);
    } catch {
      // 保存できなくても入力は続けられる
    }
  },
};
