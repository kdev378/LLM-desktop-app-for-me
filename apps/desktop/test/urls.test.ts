import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { isAllowedExternalUrl, isAppUrl, resolveAppFile } from '../dist/main/urls.js';

test('外部へ渡すのは http / https / mailto だけ', () => {
  assert.equal(isAllowedExternalUrl('https://example.com/a?b=c'), true);
  assert.equal(isAllowedExternalUrl('http://localhost:8080/'), true);
  assert.equal(isAllowedExternalUrl('mailto:someone@example.com'), true);
  for (const bad of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'file:///etc/passwd',
    'akari://app/index.html',
    'data:text/html,<script>1</script>',
    'vbscript:x',
    'https://user:pass@example.com/',
    'not a url',
    '',
    42,
    null,
  ]) {
    assert.equal(isAllowedExternalUrl(bad), false, String(bad));
  }
});

test('画面の送り主の判定', () => {
  assert.equal(isAppUrl('akari://app/index.html'), true);
  assert.equal(isAppUrl('akari://other/index.html'), false);
  assert.equal(isAppUrl('https://app/index.html'), false);
  assert.equal(isAppUrl('file:///index.html'), false);
  assert.equal(isAppUrl(''), false);
  assert.equal(isAppUrl(undefined), false);
});

test('配る場所の外を読ませない', () => {
  const root = path.resolve('/srv/renderer');
  assert.equal(resolveAppFile(root, 'akari://app/'), path.join(root, 'index.html'));
  assert.equal(
    resolveAppFile(root, 'akari://app/assets/index.js'),
    path.join(root, 'assets', 'index.js'),
  );
  for (const bad of [
    'akari://app/../secret.txt',
    'akari://app/%2e%2e/secret.txt',
    'akari://app/assets/%2e%2e/%2e%2e/secret.txt',
    'akari://app/..%2fsecret.txt',
    'akari://app/a%5c..%5c..%5csecret.txt',
    'akari://app/a%00.js',
    'akari://other/index.html',
    'https://app/index.html',
  ]) {
    const got = resolveAppFile(root, bad);
    assert.ok(got === null || got.startsWith(root + path.sep), `${bad} → ${got}`);
  }
});
