// Tests for the material and payment controls. Run: node --test controls.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadConfig, openStore, parseWebAppData, buildBalances, buildDailyClose, handleUpdate, handleCallback,
  createMoySklad, localDayKey, receiptNo,
} from './bot.mjs';

const TZ = 'Asia/Tashkent';
const TODAY = localDayKey(new Date(), TZ);

function setup(extraEnv = {}) {
  const sent = [];
  const tg = {
    sendMessage: async (chat, text, extra = {}) => { sent.push({ chat, text, extra }); return {}; },
    answerCallbackQuery: async () => ({}),
    call: async () => ({}),
  };
  const cfg = loadConfig({
    BOT_TOKEN: 'test', ROLE_IDS: 'admin:1,accountant:2,foreman:3', TIME_ZONE: TZ,
    APP_URL: 'https://example.test/index.html', ...extraEnv,
  });
  const deps = { cfg, db: openStore(':memory:'), tg, ms: createMoySklad(cfg.ms), lastDashboardDay: null };
  // Receipts belong to a supply contract. S1 is large, so normal tests never go over it.
  deps.db.createContract({ code: 'S1', name: 'Поставка материалов', contractor: 'ООО Бетон', total: 1e12,
    status: 'active', created_by: 1, type: 'supply', supplier_id: deps.db.insertSupplier('ООО Бетон') });
  return { deps, sent, last: () => sent.at(-1)?.text ?? '' };
}

// Sends a Mini App payload as the bot receives it from Telegram.
const webApp = (deps, userId, payload) => handleUpdate({
  message: { from: { id: userId }, chat: { id: userId }, web_app_data: { data: JSON.stringify(payload) } },
}, deps);

const delivery = (over = {}) => ({
  kind: 'delivery', contract: 'S1', supplier: 'ООО Бетон', material: 'Цемент М500', analog: '', unit: 'т',
  qty: '12,5', amount: 9000000, note_no: '0457', date: '', confirm: false, ...over,
});

test('parseWebAppData: delivery accepts a comma quantity and an empty date', () => {
  const f = parseWebAppData(JSON.stringify(delivery()), TODAY);
  assert.equal(f.qty, 12.5);
  assert.equal(f.date, TODAY);
  assert.equal(f.analog, null);
});

test('parseWebAppData: delivery without a note number is refused', () => {
  assert.equal(parseWebAppData(JSON.stringify(delivery({ note_no: '' })), TODAY), null);
});

test('parseWebAppData: date in the future or older than 30 days is refused', () => {
  assert.equal(parseWebAppData(JSON.stringify(delivery({ date: '2099-01-01' })), TODAY), null);
  assert.equal(parseWebAppData(JSON.stringify(delivery({ date: '2000-01-01' })), TODAY), null);
});

test('parseWebAppData: payment needs a supplier and a whole amount; note is optional', () => {
  const ok = parseWebAppData(JSON.stringify({ kind: 'payment', supplier: 'ООО Бетон', amount: 500000 }), TODAY);
  assert.equal(ok.amount, 500000);
  assert.equal(ok.note, '');
  assert.equal(parseWebAppData(JSON.stringify({ kind: 'payment', supplier: '', amount: 1 }), TODAY), null);
  assert.equal(parseWebAppData(JSON.stringify({ kind: 'payment', supplier: 'X', amount: 1.5 }), TODAY), null);
});

test('parseWebAppData: existing act and expense payloads still work', () => {
  const act = parseWebAppData(JSON.stringify({ kind: 'act', code: 'k1', amount: '400 000', text: 'Бетон' }));
  assert.deepEqual(act, { kind: 'act', code: 'K1', amount: 400000, text: 'Бетон' });
});

test('foreman records a delivery; the reply shows the supplier debt', async () => {
  const { deps, last } = setup();
  await webApp(deps, 3, delivery());
  assert.match(last(), /Поставка #1 записана/);
  assert.match(last(), /Долг поставщику: 9,000,000 UZS/);
});

test('the same delivery note number is refused for the same supplier', async () => {
  const { deps, last } = setup();
  await webApp(deps, 3, delivery());
  await webApp(deps, 3, delivery({ amount: 1000 }));
  assert.match(last(), /уже внесена/);
  assert.equal(deps.db.deliveriesOn(TODAY).length, 1);
});

test('a possible duplicate is held back until it is confirmed', async () => {
  const { deps, last } = setup();
  await webApp(deps, 3, delivery());
  await webApp(deps, 3, delivery({ note_no: '0458' }));
  assert.match(last(), /Похожая поставка уже есть/);
  assert.equal(deps.db.deliveriesOn(TODAY).length, 1);

  await webApp(deps, 3, delivery({ note_no: '0458', confirm: true }));
  const rows = deps.db.deliveriesOn(TODAY);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].duplicate_ok, 1);
  assert.match(buildDailyClose(deps, TODAY), /❗ S1 · ООО Бетон/);
});

test('an analog is recorded under the main item, so the balance stays one line', async () => {
  const { deps } = setup();
  await webApp(deps, 3, delivery({ material: 'Цемент М500', qty: '10', amount: 5000000 }));
  await webApp(deps, 3, delivery({ material: 'Цемент М400', analog: 'Цемент М500', qty: '5', amount: 2000000, note_no: '0459' }));
  const text = buildBalances(deps);
  assert.match(text, /Цемент М500: 15 т · 7,000,000 UZS · поставок 2/);
  assert.doesNotMatch(text, /Цемент М400:/);
});

test('an analog must name a material that already exists', async () => {
  const { deps, last } = setup();
  await webApp(deps, 3, delivery({ analog: 'Несуществующий' }));
  assert.match(last(), /не найден в списке/);
  assert.equal(deps.db.deliveriesOn(TODAY).length, 0);
});

test('accountant pays a supplier and gets a receipt number; the debt goes down', async () => {
  const { deps, last } = setup();
  await webApp(deps, 3, delivery());
  await webApp(deps, 2, { kind: 'payment', contract: 'S1', amount: 3000000, note: 'аванс 1', payee_name: 'Алишер', payee_phone: '+998901234567' });
  assert.match(last(), /Оплата R-0001 \d{2}\.\d{2}\.\d{4} \d{2}:\d{2} по S1 записана/);
  assert.match(last(), /Долг по договору после оплаты: 6,000,000 UZS/);
  assert.equal(receiptNo(1), 'R-0001');
});

test('a payment over the received amount is refused, even when confirmed', async () => {
  const { deps, last } = setup();
  await webApp(deps, 3, delivery({ amount: 1000000 }));
  const pay = { kind: 'payment', contract: 'S1', payee_name: 'Алишер', payee_phone: '+998901234567' };
  await webApp(deps, 2, { ...pay, amount: 2000000 });
  assert.match(last(), /Оплата больше долга не принимается/);
  await webApp(deps, 2, { ...pay, amount: 2000000, confirm: true });
  assert.match(last(), /Оплата больше долга не принимается/);
  assert.equal(deps.db.paymentsOn(TODAY).length, 0);
  await webApp(deps, 2, { ...pay, amount: 1000000 });
  assert.equal(deps.db.paymentsOn(TODAY).length, 1);
});

test('no payment without a receipt on the contract', async () => {
  const { deps, last } = setup();
  await webApp(deps, 2, { kind: 'payment', contract: 'S1', amount: 100000, payee_name: 'Алишер', payee_phone: '+998901234567' });
  assert.match(last(), /нет приёмки/);
  assert.equal(deps.db.paymentsOn(TODAY).length, 0);
});

test('a payment to a supplier with no deliveries is refused', async () => {
  const { deps, last } = setup();
  await webApp(deps, 2, { kind: 'payment', supplier: 'Никто', amount: 100 });
  assert.match(last(), /только по договору/);
});

test('roles: a foreman cannot pay a supplier, an accountant cannot record a delivery', async () => {
  const { deps, last } = setup();
  await webApp(deps, 3, { kind: 'payment', supplier: 'ООО Бетон', amount: 100 });
  assert.match(last(), /Нет доступа/);
  await webApp(deps, 2, delivery());
  assert.match(last(), /Нет доступа/);
});

test('a closed day refuses new deliveries and payments', async () => {
  const { deps, last } = setup();
  deps.db.closeDay(TODAY, 2);
  await webApp(deps, 3, delivery());
  assert.match(last(), /уже закрыт/);
  assert.equal(deps.db.deliveriesOn(TODAY).length, 0);
});

test('daily close: accountant closes the day once; the second press is refused', async () => {
  const { deps, sent, last } = setup();
  await webApp(deps, 3, delivery());
  await handleCallback({ id: 'c1', data: 'menu:close', from: { id: 2 }, message: { chat: { id: 2 } } }, deps);
  assert.match(last(), /Сверка за/);
  assert.equal(sent.at(-1).extra.reply_markup.inline_keyboard[0][0].callback_data, 'close:confirm');

  await handleCallback({ id: 'c2', data: 'close:confirm', from: { id: 2 }, message: { chat: { id: 2 } } }, deps);
  assert.equal(last(), `День ${TODAY} закрыт.`);
  assert.ok(deps.db.dayClose(TODAY));
  await handleCallback({ id: 'c3', data: 'close:confirm', from: { id: 2 }, message: { chat: { id: 2 } } }, deps);
  assert.match(buildDailyClose(deps, TODAY), /День закрыт/);
});

test('menu: foreman gets the delivery form; accountant gets payment and close buttons', async () => {
  const { deps, sent } = setup();
  await handleUpdate({ message: { from: { id: 3 }, chat: { id: 3 }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: 3 }, data: 'proj:avto2', message: { chat: { id: 3 } } }, deps);
  const foremanButtons = sent.at(-1).extra.reply_markup.inline_keyboard.flat().map((b) => b.text.replace(/^\S+ /, ''));
  assert.ok(foremanButtons.includes('Приемка (Кабул килиш) - Товар'));
  assert.ok(!foremanButtons.includes('Оплата (Тулов) - Товар'));

  await handleUpdate({ message: { from: { id: 2 }, chat: { id: 2 }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: 2 }, data: 'proj:avto2', message: { chat: { id: 2 } } }, deps);
  const accountantButtons = sent.at(-1).extra.reply_markup.inline_keyboard.flat().map((b) => b.text.replace(/^\S+ /, ''));
  assert.ok(accountantButtons.includes('Оплата (Тулов) - Товар'));
  assert.ok(accountantButtons.includes('Сверка дня'));
  assert.ok(!accountantButtons.includes('Приемка (Кабул килиш) - Товар'));
});

test('dashboard shows the day status and supplier debt', async () => {
  const { deps } = setup();
  await webApp(deps, 3, delivery());
  const { buildDashboard } = await import('./bot.mjs');
  const text = buildDashboard(deps);
  assert.match(text, /НЕ ЗАКРЫТ/);
  assert.match(text, /Поставщики \(долг\):/);
  assert.match(text, /ООО Бетон: получено/);
});
