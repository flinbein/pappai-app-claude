import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Account } from '../src/account.mjs';
import { sleep, test } from './helpers.mjs';

const credentials = {claudeAiOauth: {accessToken: 'a', refreshToken: 'b', expiresAt: Date.now() + 8 * 3600_000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'pro'}};
function setup() {
  const folder = join(mkdtempSync(join(tmpdir(), 'claude-account-')), 'claude'), news = [];
  mkdirSync(folder);
  const account = new Account({folder});
  account.onChange((status, more) => news.push({...status, ...more}));
  return {account, news, signIn: () => writeFileSync(join(folder, '.credentials.json'), JSON.stringify(credentials))};
}

test('the state of the sign-in, before it, after it and after signing out', async () => {
  const {account, news, signIn} = setup();
  assert.deepEqual(await account.status(), {state: 'login_required'});
  await assert.rejects(account.logout(), {code: 'not_logged_in'});
  signIn();
  assert.deepEqual(await account.status(), {state: 'ok', plan: 'pro'});
  await account.logout();
  assert.deepEqual(await account.status(), {state: 'login_required'});
  assert.deepEqual(news, [{state: 'login_required'}]);
});

test('a sign-in that Anthropic refuses is expired until the next one', async () => {
  const {account, news, signIn} = setup();
  signIn();
  account.expired(); account.expired();
  assert.equal((await account.status()).state, 'expired');
  assert.deepEqual(news, [{state: 'expired'}]);
  await sleep(20);
  signIn();
  assert.equal((await account.status()).state, 'ok');
});

test('the models that the program offers', async () => {
  const {account, signIn} = setup();
  signIn();
  const models = await account.models();
  assert.ok(models.length > 1 && models.every(m => m.id && m.name && Array.isArray(m.efforts)), JSON.stringify(models));
  assert.equal(models.filter(m => m.isDefault).length, 1, JSON.stringify(models));
});
