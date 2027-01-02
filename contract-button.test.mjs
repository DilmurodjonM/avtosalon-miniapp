// Tests for the "Новый договор" button flow and contract approval. Run: node --test contract-button.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, openStore, handleUpdate, handleCallback, createMoySklad } from './bot.mjs';

const TZ = 'Asia/Tashkent';

function setup() {
  const sent = [];
  const tg = {
    sendMessage: async (chat, text, extra = {}) => { sent.push({ chat, text, extra }); return {}; },
    answerCallbackQuery: async () => ({}),
    call: async () => ({}),
  };
  const cfg = loadConfig({
    BOT_TOKEN: 'test', ROLE_IDS: 'admin:1,admin:5,accountant:2,foreman:3,controller:4', TIME_ZONE: TZ,
    APP_URL: 'https://example.test/index.html',
  });
  const deps = { cfg, db: openStore(':memory:'), tg, ms: createMoySklad(cfg.ms), lastDashboardDay: null };
  return { deps, sent };
}

const text = (deps, userId, t) => handleUpdate({
  message: { from: { id: userId }, chat: { id: userId }, text: t },
}, deps);
const press = (deps, userId, data, chat = userId) => handleCallback({
  id: 'cb', from: { id: userId }, data, message: { chat: { id: chat } },
}, deps);
const buttons = (sent) => sent.at(-1).extra.reply_markup.inline_keyboard.flat().map((b) => b.text.replace(/^\S+ /, ''));

async function enterContract(deps, userId, [code, name, contractor, total]) {
  await press(deps, userId, 'menu:newcontract');
  await text(deps, userId, code);
  await text(deps, userId, name);
  await text(deps, userId, contractor);
  await text(deps, userId, total);
}

test('button is on /start for admin, controller and accountant, not for foreman', async () => {
  const { deps, sent } = setup();
  for (const id of [1, 4, 2]) {
    await text(deps, id, '/start');
    await press(deps, id, 'proj:avto2');
    assert.ok(buttons(sent).includes('Договор (Келишув) - Товар'), `user ${id} should see the button`);
  }
  for (const id of [3]) {
    await text(deps, id, '/start');
    await press(deps, id, 'proj:avto2');
    assert.ok(!buttons(sent).includes('Договор (Келишув) - Товар'), `user ${id} should not see the button`);
  }
});

test('admin flow asks four questions and saves an active contract', async () => {
  const { deps, sent } = setup();
  await enterContract(deps, 1, ['k1', 'Каркас шоурума', 'ООО Али', '500000000']);
  const c = deps.db.getContract('K1');
  assert.equal(c.status, 'active');
  assert.equal(c.total, 500000000);
  assert.equal(c.name, 'Каркас шоурума');
  assert.match(sent.at(-1).text, /создан/);
});

test('flow re-asks on a bad amount and keeps the step', async () => {
  const { deps, sent } = setup();
  await press(deps, 1, 'menu:newcontract');
  await text(deps, 1, 'K2');
  await text(deps, 1, 'Склад');
  await text(deps, 1, 'ООО Бета');
  await text(deps, 1, 'много');
  assert.match(sent.at(-1).text, /целое число/);
  await text(deps, 1, '1000');
  assert.equal(deps.db.getContract('K2').total, 1000);
});

test('accountant contract is pending until admin approves', async () => {
  const { deps, sent } = setup();
  await enterContract(deps, 2, ['K6', 'Склад', 'ООО Эпсилон', '100000000']);
  assert.equal(deps.db.getContract('K6').status, 'pending');
  assert.equal(deps.db.getContract('K6').created_by, 2);
  assert.match(sent.at(-1).text, /отправлен на утверждение/);
});

test('controller contract is pending; admins are asked to approve; act is blocked until approved', async () => {
  const { deps, sent } = setup();
  await enterContract(deps, 4, ['K3', 'Офисы', 'ООО Гамма', '200000000']);
  const c = deps.db.getContract('K3');
  assert.equal(c.status, 'pending');
  const approvals = sent.filter((m) => m.extra.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `contract:approve:${c.id}`);
  assert.deepEqual(approvals.map((m) => m.chat).sort(), [1, 5]);

  await text(deps, 3, '/act K3 1000 Бетон');
  assert.match(sent.at(-1).text, /ещё не утверждён/);
  assert.equal(deps.db.pendingActs().length, 0);

  await press(deps, 5, `contract:approve:${c.id}`);
  assert.equal(deps.db.getContract('K3').status, 'active');
  await text(deps, 3, '/act K3 1000 Бетон');
  assert.match(sent.at(-1).text, /создан/);
});

test('controller cannot approve; rejected contract blocks expenses', async () => {
  const { deps, sent } = setup();
  await enterContract(deps, 4, ['K4', 'Сервис', 'ООО Дельта', '300000000']);
  const c = deps.db.getContract('K4');
  await press(deps, 4, `contract:approve:${c.id}`);
  assert.equal(deps.db.getContract('K4').status, 'pending');
  await press(deps, 1, `contract:reject:${c.id}`);
  assert.equal(deps.db.getContract('K4').status, 'rejected');
  await text(deps, 2, '/expense K4 1000 Цемент');
  assert.match(sent.at(-1).text, /отклонён/);
});

test('/cancel drops an unfinished contract entry', async () => {
  const { deps } = setup();
  await press(deps, 1, 'menu:newcontract');
  await text(deps, 1, 'K5');
  await text(deps, 1, '/cancel');
  await text(deps, 1, 'Склад');
  assert.equal(deps.db.getContract('K5'), null);
});
