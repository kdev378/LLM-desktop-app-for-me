import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '@akari/core';
import { CliInstaller, splitPath } from '../dist/main/cli-install.js';

/** 「ターミナルから使う」（09-security.md「P9 で決めたこと」）。Linux の動きを、使い捨てのホームで確かめる。 */

const logger = createLogger({ level: 'error', sink: () => {} });

async function setup() {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'akari-cli-install-')));
  const resources = path.join(base, 'app', 'resources');
  await fs.mkdir(path.join(resources, 'bin'), { recursive: true });
  await fs.writeFile(path.join(resources, 'bin', 'akari'), '#!/bin/sh\n', { mode: 0o755 });
  const home = path.join(base, 'home');
  await fs.mkdir(home);
  return { base, resources, home };
}

test('Linux: つなぐと ~/.local/bin/akari にリンクができ、やめると消える', async () => {
  const { resources, home } = await setup();
  const bin = path.join(home, '.local', 'bin');
  const cli = new CliInstaller({
    packaged: true,
    resourcesPath: resources,
    logger,
    platform: 'linux',
    home,
    env: { PATH: `/usr/bin:${bin}` },
  });
  assert.equal((await cli.status()).state, 'not-installed');
  const on = await cli.install();
  assert.equal(on.state, 'installed');
  assert.equal(on.where, path.join(bin, 'akari'));
  assert.equal(await fs.readlink(path.join(bin, 'akari')), path.join(resources, 'bin', 'akari'));
  assert.match(on.note ?? '', /新しく開いたターミナル/);
  // もう一度押しても壊れない
  assert.equal((await cli.install()).state, 'installed');
  const off = await cli.uninstall();
  assert.equal(off.state, 'not-installed');
  await assert.rejects(fs.lstat(path.join(bin, 'akari')));
});

test('Linux: 置き場に自分のものでないファイルがあれば、上書きも削除もしない', async () => {
  const { resources, home } = await setup();
  const bin = path.join(home, '.local', 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'akari'), 'someone else');
  const cli = new CliInstaller({
    packaged: true,
    resourcesPath: resources,
    logger,
    platform: 'linux',
    home,
    env: {},
  });
  const s = await cli.status();
  assert.equal(s.state, 'conflict');
  await assert.rejects(cli.install(), /上書きしません/);
  assert.equal((await cli.uninstall()).state, 'conflict');
  assert.equal(await fs.readFile(path.join(bin, 'akari'), 'utf8'), 'someone else');
});

test('PATH に置き場が無ければ、足し方を案内する', async () => {
  const { resources, home } = await setup();
  const cli = new CliInstaller({
    packaged: true,
    resourcesPath: resources,
    logger,
    platform: 'linux',
    home,
    env: { PATH: '/usr/bin' },
  });
  const s = await cli.install();
  assert.match(s.note ?? '', /PATH に入っていない/);
  await cli.uninstall();
});

test('ソースから動かしているとき・AppImage では使えないと言う（何もしない）', async () => {
  const { resources, home } = await setup();
  const dev = new CliInstaller({
    packaged: false,
    resourcesPath: resources,
    logger,
    platform: 'linux',
    home,
    env: {},
  });
  assert.equal((await dev.status()).state, 'unavailable');
  await assert.rejects(dev.install());
  const appImage = new CliInstaller({
    packaged: true,
    resourcesPath: resources,
    logger,
    platform: 'linux',
    home,
    env: { APPIMAGE: '/tmp/Akari.AppImage' },
  });
  const s = await appImage.status();
  assert.equal(s.state, 'unavailable');
  assert.match(s.note ?? '', /\.deb/);
  await assert.rejects(fs.lstat(path.join(home, '.local')));
});

test('Windows の PATH の分け方: 空の項目を捨てる', () => {
  assert.deepEqual(splitPath('C:\\a;;C:\\b ; '), ['C:\\a', 'C:\\b']);
});
