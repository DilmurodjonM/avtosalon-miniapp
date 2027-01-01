// Payment chain for acts: foreman confirms -> admin approves -> accountant pays.
// Run: node --test payment-chain.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, openStore, handleUpdate, handleCallback, createMoySklad } from './bot.mjs';

const TZ = 'Asia/Tashkent';
const FOREMAN = 3, ADMIN = 1, ADMIN2 = 5, ACCOUNTANT = 2;

function setup() {
  const sent = [];
  const answers = [];
  const tg = {
    sendMessage: async (chat, text, extra = {}) => { sent.push({ chat, text, extra }); return {}; },
    answerCallbackQuery: async (id, text, alert) => { answers.push({ text, alert }); return {}; },
    call: async () => ({}),
  };
  const cfg = loadConfig({
    BOT_TOKEN: 'test', ROLE_IDS: 'admin:1,admin:5,accountant:2,foreman:3', TIME_ZONE: TZ,
    APP_URL: 'https://example.test/index.html',
  });
  const deps = { cfg, db: openStore(':memory:'), tg, ms: createMoySklad(cfg.ms), lastDashboardDay: null };
  deps.db.createContract({ code: 'K1', name: 'Каркас', contractor: 'ООО Али', total: 1000000 });
  return { deps, sent, answers, last: () => answers.at(-1) };
}
const press = (deps, userId, data) => handleCallback({
  id: 'cb', from: { id: userId }, data, message: { chat: { id: userId } },
}, deps);
const text = (deps, userId, t) => handleUpdate({
  message: { from: { id: userId }, chat: { id: userId }, text: t },
}, deps);
const submitAct = (deps, userId) => handleUpdate({
  message: { from: { id: userId }, chat: { id: userId }, text: '/act K1 300000 Бетон' },
}, deps);

test('an act cannot be approved before the foreman confirms', async () => {
  const { deps, last } = setup();
  await submitAct(deps, FOREMAN);
  await press(deps, ADMIN, 'act:approve:1');
  assert.equal(deps.db.getAct(1).status, 'pending');
  assert.match(last().text, /Нет подтверждения прораба/);
});

test('no payment without foreman confirmation and admin approval', async () => {
  const { deps, last } = setup();
  await submitAct(deps, FOREMAN);
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  assert.equal(deps.db.getAct(1).paid_at, null);
  assert.equal(deps.db.spent(1), 0);
  assert.match(last().text, /Оплата запрещена/);
});

test('confirmed but not approved: payment refused', async () => {
  const { deps, last } = setup();
  await submitAct(deps, FOREMAN);
  await press(deps, FOREMAN, 'act:confirm:1');
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  assert.equal(deps.db.getAct(1).paid_at, null);
  assert.equal(deps.db.spent(1), 0);
  assert.match(last().text, /Нет утверждения администратора/);
});

test('database guard refuses payment of an approved act with no foreman confirmation', async () => {
  const { deps } = setup();
  await submitAct(deps, FOREMAN);
  deps.db.decideAct(1, 'approved', ADMIN); // bypass the button checks on purpose
  assert.equal(deps.db.markActPaid(1, ACCOUNTANT), 0);
  assert.equal(deps.db.getAct(1).paid_at, null);
});

test('the admin who approved cannot also pay', async () => {
  const { deps, last } = setup();
  await submitAct(deps, FOREMAN);
  await press(deps, FOREMAN, 'act:confirm:1');
  await press(deps, ADMIN, 'act:approve:1');
  await press(deps, ADMIN, 'pay:pay:1');
  assert.equal(deps.db.getAct(1).paid_at, null);
  assert.match(last().text, /тот же, кто утвердил/);
});

test('happy path: confirm, approve, accountant pays once', async () => {
  const { deps, sent } = setup();
  await submitAct(deps, FOREMAN);
  await press(deps, FOREMAN, 'act:confirm:1');
  await press(deps, ADMIN2, 'act:approve:1');
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  assert.equal(deps.db.spent(1), 0, 'nothing is paid before the payee is named');
  await text(deps, ACCOUNTANT, 'Алишер Каримов, +998901234567');
  const act = deps.db.getAct(1);
  assert.equal(act.paid_by, ACCOUNTANT);
  assert.equal(deps.db.spent(1), 300000);
  assert.match(sent.at(-1).text, /оплачен[\s\S]*Получил: Алишер Каримов, тел\. \+998901234567/);
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  await text(deps, ACCOUNTANT, 'Алишер Каримов, +998901234567');
  assert.equal(deps.db.spent(1), 300000, 'second payment must not be recorded');
});

test('foreman cannot approve or pay', async () => {
  const { deps } = setup();
  await submitAct(deps, FOREMAN);
  await press(deps, FOREMAN, 'act:confirm:1');
  await press(deps, FOREMAN, 'act:approve:1');
  assert.equal(deps.db.getAct(1).status, 'pending');
  await press(deps, FOREMAN, 'pay:pay:1');
  assert.equal(deps.db.getAct(1).paid_at, null);
});
