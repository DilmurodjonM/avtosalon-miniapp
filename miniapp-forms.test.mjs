// Tests for the Mini App contract form and the remarks on deliveries and contracts.
// Run: node --test miniapp-forms.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, openStore, parseWebAppData, handleUpdate, handleCallback, createMoySklad, localDayKey, setupMenuButton, formKinds } from './bot.mjs';

const TZ = 'Asia/Tashkent';
const TODAY = localDayKey(new Date(), TZ);

function setup() {
  const sent = [];
  const tg = {
    sendMessage: async (chat, text, extra = {}) => { sent.push({ chat, text, extra }); return {}; },
    answerCallbackQuery: async () => ({}),
    call: async () => ({}),
  };
  const cfg = loadConfig({
    BOT_TOKEN: 'test', ROLE_IDS: 'admin:1,accountant:2,foreman:3,controller:4', TIME_ZONE: TZ,
    APP_URL: 'https://example.test/index.html',
  });
  const deps = { cfg, db: openStore(':memory:'), tg, ms: createMoySklad(cfg.ms), lastDashboardDay: null };
  return { deps, sent };
}

const webApp = (deps, userId, payload) => handleUpdate({
  message: { from: { id: userId }, chat: { id: userId }, web_app_data: { data: JSON.stringify(payload) } },
}, deps);
const press = (deps, userId, data) => handleCallback({
  id: 'cb', from: { id: userId }, data, message: { chat: { id: userId } },
}, deps);
const contractForm = (over = {}) => ({
  kind: 'contract', code: 'k2', name: 'Офис', contractor: 'ООО Строй', total: '120 000 000', note: 'Второй этаж', ...over,
});
const allButtons = (sent) => sent.flatMap((m) => (m.extra.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text.replace(/^\S+ /, '')));

test('parseWebAppData: contract form gets an upper-case code, a whole total and a remark', () => {
  const f = parseWebAppData(JSON.stringify(contractForm()), TODAY);
  assert.deepEqual(f, { kind: 'contract', code: 'K2', name: 'Офис', contractor: 'ООО Строй', total: 120000000, note: 'Второй этаж', type: 'service', due_date: null, phone: null, items: null });
});

test('parseWebAppData: contract form refuses a bad code, an empty name, or a fractional total', () => {
  assert.equal(parseWebAppData(JSON.stringify(contractForm({ code: 'К 2' })), TODAY), null);
  assert.equal(parseWebAppData(JSON.stringify(contractForm({ name: '  ' })), TODAY), null);
  assert.equal(parseWebAppData(JSON.stringify(contractForm({ total: '1.5' })), TODAY), null);
});

test('parseWebAppData: remark is optional on a delivery and kept when given', () => {
  const base = { kind: 'delivery', contract: 'S1', material: 'Цемент', unit: 'т', qty: '2', amount: 1000, note_no: '1' };
  assert.equal(parseWebAppData(JSON.stringify(base), TODAY).note, '');
  assert.equal(parseWebAppData(JSON.stringify({ ...base, note: 'Ночью, без весов' }), TODAY).note, 'Ночью, без весов');
});

test('admin submits the contract form: contract is active at once', async () => {
  const { deps, sent } = setup();
  await webApp(deps, 1, contractForm());
  const c = deps.db.getContract('K2');
  assert.equal(c.status, 'active');
  assert.equal(c.note, 'Второй этаж');
  assert.match(sent.at(-1).text, /K2 создан|создан/);
});

test('accountant submits the contract form: pending, and admin gets the approve button', async () => {
  const { deps, sent } = setup();
  await webApp(deps, 2, contractForm());
  assert.equal(deps.db.getContract('K2').status, 'pending');
  const toAdmin = sent.find((m) => m.chat === 1 && m.extra.reply_markup);
  assert.ok(toAdmin, 'admin should be asked to approve');
  assert.ok(allButtons([toAdmin]).includes('Утвердить'));
});

test('foreman cannot create a contract from the form', async () => {
  const { deps, sent } = setup();
  await webApp(deps, 3, contractForm());
  assert.equal(deps.db.getContract('K2'), null);
  assert.match(sent.at(-1).text, /Договоры создаёт только/);
});

test('a contract code that already exists is refused from the form', async () => {
  const { deps, sent } = setup();
  await webApp(deps, 1, contractForm());
  await webApp(deps, 1, contractForm());
  assert.match(sent.at(-1).text, /уже существует/);
});

test('an act from the form is refused while its contract is still pending', async () => {
  const { deps, sent } = setup();
  await webApp(deps, 2, contractForm()); // pending
  await webApp(deps, 3, { kind: 'act', code: 'K2', amount: 500000, text: 'Кладка' });
  assert.match(sent.at(-1).text, /ещё не утверждён/);
});

test('a delivery saves its remark', async () => {
  const { deps } = setup();
  deps.db.createContract({ code: 'S1', name: 'Цемент', contractor: 'ООО Бетон', total: 1e12, status: 'active', created_by: 1, type: 'supply', supplier_id: deps.db.insertSupplier('ООО Бетон') });
  await webApp(deps, 3, { kind: 'delivery', contract: 'S1', material: 'Цемент', unit: 'т', qty: '2',
    amount: 1000000, note_no: '77', note: 'Частично', date: '' });
  assert.equal(deps.db.deliveriesOn(TODAY)[0].note, 'Частично');
});

test('menu: the contract form button is shown to admin and controller, not to foreman', async () => {
  const { deps, sent } = setup();
  for (const id of [1, 4]) {
    await handleUpdate({ message: { from: { id }, chat: { id }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: id }, data: 'proj:avto2', message: { chat: { id: id } } }, deps);
    assert.ok(sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((b) => b.web_app?.url.includes('kind=contract')), `user ${id}`);
  }
  await handleUpdate({ message: { from: { id: 3 }, chat: { id: 3 }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: 3 }, data: 'proj:avto2', message: { chat: { id: 3 } } }, deps);
  assert.ok(!sent.at(-1).extra.reply_markup.inline_keyboard.flat().some((b) => b.web_app?.url.includes('kind=contract')));
});

test('menu buttons are colored: every button has a valid style', async () => {
  const { deps, sent } = setup();
  for (const id of [1, 2, 3]) {
    await handleUpdate({ message: { from: { id }, chat: { id }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: id }, data: 'proj:avto2', message: { chat: { id: id } } }, deps);
    const buttons = sent.at(-1).extra.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.length > 0);
    for (const b of buttons) {
      if (b.callback_data === 'menu:projects' || b.callback_data?.startsWith('proj:')) continue;
      assert.ok(['primary', 'success', 'danger', undefined].includes(b.style), `${id}: ${b.text}`);
    }
  }
});

test('setupMenuButton sets a web_app menu button when APP_URL is https', async () => {
  const { deps } = setup();
  const calls = [];
  deps.tg.call = async (method, body) => { calls.push({ method, body }); return true; };
  assert.equal(await setupMenuButton(deps), true);
  assert.equal(calls[0].method, 'setChatMenuButton');
  assert.equal(calls[0].body.menu_button.type, 'web_app');
  assert.equal(calls[0].body.menu_button.web_app.url, 'https://example.test/index.html');
});

test('setupMenuButton does nothing when APP_URL is empty', async () => {
  const { deps } = setup();
  deps.cfg.appUrl = '';
  const calls = [];
  deps.tg.call = async (method) => { calls.push(method); return true; };
  assert.equal(await setupMenuButton(deps), false);
  assert.equal(calls.length, 0);
});

test('home button lists only the forms this role may open', async () => {
  const { deps, sent } = setup();
  await handleUpdate({ message: { from: { id: 3 }, chat: { id: 3 }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: 3 }, data: 'proj:avto2', message: { chat: { id: 3 } } }, deps);
  const home = sent.at(-1).extra.reply_markup.inline_keyboard.flat().find((b) => b.web_app?.url.includes('kind=home'));
  assert.ok(home, 'foreman gets a home button');
  const k = new URL(home.web_app.url).searchParams.get('k').split(',');
  assert.ok(k.includes('delivery') && k.includes('act'));
  assert.ok(!k.includes('expense') && !k.includes('contract') && !k.includes('payment'));
  assert.deepEqual(formKinds('accountant').sort(), ['contract', 'expense', 'payment', 'salary']);
});

test('contract list shows paid, partly paid or not paid, with paid and remaining amounts', async () => {
  const { deps, sent } = setup();
  await webApp(deps, 1, { kind: 'contract', code: 'K1', name: 'Каркас', contractor: 'ООО А', total: 1000000, note: '' });
  await webApp(deps, 1, { kind: 'contract', code: 'K2', name: 'Офис', contractor: 'ООО Б', total: 500000, note: '' });
  await webApp(deps, 1, { kind: 'contract', code: 'K3', name: 'Склад', contractor: 'ООО В', total: 200000, note: '' });
  // K1 paid in full, K2 partly paid, K3 not paid
  deps.db.createPayment({ contract_id: deps.db.getContract('K1').id, kind: 'expense', amount: 1000000, note: 'a', created_by: 1 });
  deps.db.createPayment({ contract_id: deps.db.getContract('K2').id, kind: 'expense', amount: 200000, note: 'b', created_by: 1 });
  await handleUpdate({ message: { from: { id: 1 }, chat: { id: 1 }, text: '/contracts' } }, deps);
  const text = sent.at(-1).text;
  assert.match(text, /K1 Каркас\n  Оплачен полностью\n  оплачено 1,000,000 UZS из 1,000,000 UZS · остаток 0 UZS/);
  assert.match(text, /K2 Офис\n  Частично оплачен\n  оплачено 200,000 UZS из 500,000 UZS · остаток 300,000 UZS/);
  assert.match(text, /K3 Склад\n  Не оплачен\n  оплачено 0 UZS из 200,000 UZS · остаток 200,000 UZS/);
});
