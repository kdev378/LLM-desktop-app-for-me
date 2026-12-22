import path from 'node:path';

/**
 * 画面の読み込みと外部リンクの判定。Electron に依存しない（単体で試せるように）。
 * 仕様: docs/spec/09-security.md「Electron の設定」
 */

export const APP_SCHEME = 'akari';
export const APP_HOST = 'app';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const APP_ENTRY = `${APP_ORIGIN}/index.html`;

/**
 * 画面の Content-Security-Policy。自分の配信するスクリプトと CSS だけを許し、
 * 外への通信（connect / img / font / frame）は一切許さない。img の blob: は、画面が自分で作る添付の画像の表示用（外へは出ない）。
 * 画面からの通信はすべて IPC でメインを経由する。
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/** 既定のブラウザ等へ渡してよい URL か。http / https / mailto だけ。資格情報の入った URL は渡さない。 */
export function isAllowedExternalUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 8192) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (!EXTERNAL_SCHEMES.has(url.protocol)) return false;
  if (url.protocol !== 'mailto:' && (url.username !== '' || url.password !== '')) return false;
  if (url.protocol !== 'mailto:' && url.hostname === '') return false;
  return true;
}

/** 画面の側から来た呼び出しか（送り主のフレームの URL で確かめる）。 */
export function isAppUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return url.protocol === `${APP_SCHEME}:` && url.host === APP_HOST;
  } catch {
    return false;
  }
}

/**
 * akari://app/<path> を、配信するファイルの絶対パスへ。範囲外・不正なら null。
 * `..` や符号化した区切りで、配信の場所の外を読ませない。
 */
export function resolveAppFile(root: string, raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.host !== APP_HOST) return null;
  let rel: string;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (rel.includes('\0') || rel.includes('\\')) return null;
  if (rel === '/' || rel === '') rel = '/index.html';
  const base = path.resolve(root);
  const file = path.resolve(base, '.' + rel);
  if (file !== base && !file.startsWith(base + path.sep)) return null;
  return file;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

export function contentTypeOf(file: string): string | null {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? null;
}
