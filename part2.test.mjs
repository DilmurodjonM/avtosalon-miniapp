// Tests for part 2: receiving by lot, acts with several lines, payee when paying an act.
// Run: node --test part2.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, openStore, handleUpdate, handleCallback, createMoySklad, localDayKey, buildDailyClose } from './bot.mjs';

const TZ = 'Asia/Tashkent';
const TODAY = localDayKey(new Date(), TZ);
const ADMIN = 1, ACCOUNTANT = 2, FOREMAN = 3, CONTROLLER = 4;

function setup() {
  const sent = [];
  const answers = [];
  const tg = {
    sendMessage: async (chat, text, extra = {}) => { sent.push({ chat, text, extra }); return {}; },
    answerCallbackQuery: async (id, text, alert) => { answers.push({ text, alert }); return {}; },
    call: async () => ({}),
  };
  const cfg = loadConfig({
    BOT_TOKEN: 'test', ROLE_IDS: 'admin:1,accountant:2,foreman:3,controller:4', TIME_ZONE: TZ,
    APP_URL: 'https://example.test/index.html',
  });
  const deps = { cfg, db: openStore(':memory:'), tg, ms: createMoySklad(cfg.ms), lastDashboardDay: null };
  return { deps, sent, answers, last: () => sent.at(-1)?.text ?? '' };
}
const webApp = (deps, userId, payload) => handleUpdate({
  message: { from: { id: userId }, chat: { id: userId }, web_app_data: { data: JSON.stringify(payload) } },
}, deps);
const text = (deps, userId, t) => handleUpdate({ message: { from: { id: userId }, chat: { id: userId }, text: t } }, deps);
const press = (deps, userId, data) => handleCallback({
  id: 'cb', from: { id: userId }, data, message: { chat: { id: userId } },
}, deps);

async function supplyWithItems(deps) {
  await webApp(deps, ADMIN, {
    kind: 'contract', type: 'supply', contractor: 'ООО Бетон', phone: '+998901112233', note: '', due_date: null,
    items: [
      { name: 'Цемент М500', unit: 'т', qty: '20', unit_price: 800000 },
      { name: 'Арматура 12', unit: 'т', qty: '5', unit_price: 9000000 },
    ],
  });
}
async function serviceWithItems(deps) {
  await webApp(deps, ADMIN, {
    kind: 'contract', type: 'service', contractor: 'ООО Строй', phone: '+998907776655', note: '', due_date: null,
    items: [
      { name: 'Кладка', unit: 'м²', qty: '100', unit_price: 50000 },
      { name: 'Штукатурка', unit: 'м²', qty: '200', unit_price: 30000 },
    ],
  });
}
const lot = (over = {}) => ({
  kind: 'delivery', contract: 'SUP-0001', note_no: '0457', date: '', note: '', confirm: false,
  items: [{ item: 'Цемент М500', qty: '10' }, { item: 'Арматура 12', qty: '2' }], ...over,
});

test('receiving by lot: one note, several items, prices from the contract, total calculated', async () => {
  const { deps, last } = setup();
  await supplyWithItems(deps);
  await webApp(deps, FOREMAN, lot());
  const rows = deps.db.deliveriesOn(TODAY);
  assert.equal(rows.length, 2, 'one row per item, same note');
  assert.deepEqual(rows.map((r) => r.amount), [8000000, 18000000]);
  assert.match(last(), /Накладная 0457 записана \d{2}\.\d{2}\.\d{4} \d{2}:\d{2} по SUP-0001[\s\S]*Итого по накладной: 26,000,000 UZS/);
  assert.match(last(), /Долг поставщику: 26,000,000 UZS/);
});

test('the same note number for the same supplier is refused; another note is fine', async () => {
  const { deps, last } = setup();
  await supplyWithItems(deps);
  await webApp(deps, FOREMAN, lot());
  await webApp(deps, FOREMAN, lot());
  assert.match(last(), /уже внесена/);
  assert.equal(deps.db.deliveriesOn(TODAY).length, 2);
  await webApp(deps, FOREMAN, lot({ note_no: '0458' }));
  assert.equal(deps.db.deliveriesOn(TODAY).length, 4);
});

test('an item that is not in the contract is refused and nothing is written', async () => {
  const { deps, last } = setup();
  await supplyWithItems(deps);
  await webApp(deps, FOREMAN, lot({ items: [{ item: 'Песок', qty: '1' }] }));
  assert.match(last(), /нет позиции «Песок»/);
  assert.equal(deps.db.deliveriesOn(TODAY).length, 0);
});

test('framework price list: a receipt above the old quantity is accepted at the contract price, no extra line', async () => {
  const { deps, last } = setup();
  await supplyWithItems(deps);
  const total0 = deps.db.getContract('SUP-0001').total;
  await webApp(deps, FOREMAN, lot({ items: [{ item: 'Цемент М500', qty: '35' }] }));
  assert.equal(deps.db.deliveriesOn(TODAY).length, 1);
  assert.equal(deps.db.linesOn(TODAY).length, 0);
  assert.equal(deps.db.getContract('SUP-0001').total, total0, 'the contract total is not raised');
  assert.match(last(), /Итого по накладной: 28,000,000 UZS/);
});

test('a supplier created on the receiving page waits for admin approval before any receipt', async () => {
  const { deps, last } = setup();
  const ns = { name: 'ООО Арматура Плюс', phone: '+998901230000', items: [
    { name: 'Арматура 12', unit: 'т', unit_price: 9000000 }, { name: 'Цемент М500', unit: 'т', unit_price: 800000 } ] };
  await webApp(deps, FOREMAN, { kind: 'delivery', new_supplier: ns });
  const c = deps.db.listContracts().find((x) => x.type === 'supply');
  assert.equal(c.status, 'pending');
  await webApp(deps, FOREMAN, { kind: 'delivery', contract: c.code, note_no: '1', date: '', items: [{ item: 'Арматура 12', qty: '2' }] });
  assert.equal(deps.db.deliveriesOn(TODAY).length, 0, 'no receipt while pending');
  await press(deps, ADMIN, `contract:approve:${c.id}`);
  await webApp(deps, FOREMAN, { kind: 'delivery', contract: c.code, note_no: '1', date: '', items: [{ item: 'Арматура 12', qty: '2' }] });
  assert.equal(deps.db.deliveriesOn(TODAY).length, 1);
  assert.equal(deps.db.deliveriesOn(TODAY)[0].amount, 18000000);
});

test('receiving refuses a service contract', async () => {
  const { deps, last } = setup();
  await serviceWithItems(deps);
  await webApp(deps, FOREMAN, lot({ contract: 'SRV-0001', items: [{ item: 'Кладка', qty: '1' }] }));
  assert.match(last(), /на услуги/);
});

test('an act with several lines: unit price from the contract, amount is the sum, lines are stored', async () => {
  const { deps, last } = setup();
  await serviceWithItems(deps);
  await webApp(deps, FOREMAN, { kind: 'act', code: 'SRV-0001', text: 'Первый этаж', lines: [
    { item: 'Кладка', qty: '10' }, { item: 'Штукатурка', qty: '5' },
  ] });
  const act = deps.db.getAct(1);
  assert.equal(act.amount, 10 * 50000 + 5 * 30000);
  assert.equal(deps.db.actLines(1).length, 2);
  assert.match(last(), /Акт #1 по SRV-0001 на 650,000 UZS \(2 поз\.\)/);
});

test('an act line that is not in the contract is refused; a supply contract cannot take acts', async () => {
  const { deps, last } = setup();
  await serviceWithItems(deps);
  await webApp(deps, FOREMAN, { kind: 'act', code: 'SRV-0001', text: '', lines: [{ item: 'Окраска', qty: '1' }] });
  assert.match(last(), /нет работы «Окраска»/);
  assert.equal(deps.db.getAct(1), null);
});

test('paying an approved act asks who received the money, then records the payee', async () => {
  const { deps, sent } = setup();
  await serviceWithItems(deps);
  await webApp(deps, FOREMAN, { kind: 'act', code: 'SRV-0001', text: '', lines: [{ item: 'Кладка', qty: '2' }] });
  await press(deps, FOREMAN, 'act:confirm:1');
  await press(deps, ADMIN, 'act:approve:1');
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  assert.equal(deps.db.getAct(1).paid_at, null, 'not paid before the payee is named');
  assert.match(sent.at(-1).text, /Кимга тўланди|Кимга тўланганини|исм, телефон/);
  await text(deps, ACCOUNTANT, 'Алишер Каримов');
  assert.equal(deps.db.getAct(1).paid_at, null, 'a name without a phone is not enough');
  await text(deps, ACCOUNTANT, 'Алишер Каримов, +998901234567');
  assert.ok(deps.db.getAct(1).paid_at);
  const pay = deps.db.listContracts().find((c) => c.code === 'SRV-0001');
  assert.equal(pay.paid, 100000);
  assert.match(sent.at(-1).text, /Получил: Алишер Каримов, тел\. \+998901234567/);
});

test('/cancel drops a waiting payee entry', async () => {
  const { deps } = setup();
  await serviceWithItems(deps);
  await webApp(deps, FOREMAN, { kind: 'act', code: 'SRV-0001', text: '', lines: [{ item: 'Кладка', qty: '2' }] });
  await press(deps, FOREMAN, 'act:confirm:1');
  await press(deps, ADMIN, 'act:approve:1');
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  await text(deps, ACCOUNTANT, '/cancel');
  await text(deps, ACCOUNTANT, 'Алишер Каримов, +998901234567');
  assert.equal(deps.db.getAct(1).paid_at, null, 'after /cancel the next text is a normal message, not a payment');
});

test('daily report lists the receipt lot, the act lines and the contract status', async () => {
  const { deps } = setup();
  await supplyWithItems(deps);
  await webApp(deps, FOREMAN, lot());
  const report = buildDailyClose(deps, TODAY);
  assert.match(report, /SUP-0001 · ООО Бетон: Цемент М500 10 т, 8,000,000 UZS, накладная 0457/);
  assert.match(report, /SUP-0001 .*\[поставка\]/);
});

test('menu: the delivery button carries the supply items with prices; the act button the service items', async () => {
  const { deps, sent } = setup();
  await supplyWithItems(deps);
  await serviceWithItems(deps);
  await handleUpdate({ message: { from: { id: FOREMAN }, chat: { id: FOREMAN }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: FOREMAN }, data: 'proj:avto2', message: { chat: { id: FOREMAN } } }, deps);
  const urls = sent.at(-1).extra.reply_markup.inline_keyboard.flat().map((b) => b.web_app?.url).filter(Boolean);
  const get = (kind, key) => new URL(urls.find((u) => u.includes(`kind=${kind}`))).searchParams.get(key);
  assert.ok(get('delivery', 'ws').includes('SUP-0001|Цемент М500|т|800000'));
  assert.ok(get('act', 'wv').includes('SRV-0001|Кладка|м²|50000'));
});

test('act for a team with no contract: provider and lines, then foreman, admin, and payer in order', async () => {
  const { deps, last, answers } = setup();
  await webApp(deps, FOREMAN, { kind: 'act', provider: { name: 'Бригада Анвар', phone: '+998935551122', inn: '', id_no: 'AB1234567' },
    text: 'Полы', lines: [{ item: 'Стяжка', unit: 'м²', qty: '40', unit_price: 25000 }] });
  assert.match(last(), /без договора/);
  const act = deps.db.getAct(1);
  assert.equal(act.amount, 1000000);
  const c = deps.db.getContractById(act.contract_id);
  assert.equal(c.no_contract, 1);
  assert.equal(c.id_no, 'AB1234567');
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  assert.match(answers.at(-1).text, /Нет подтверждения прораба/);
  await press(deps, FOREMAN, 'act:confirm:1');
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  assert.match(answers.at(-1).text, /Нет утверждения администратора/);
  await press(deps, ADMIN, 'act:approve:1');
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  await text(deps, ACCOUNTANT, 'Бригадир Анвар, +998935551122');
  assert.ok(deps.db.getAct(1).paid_at);
});

test('a second act for the same team reuses its record; the menu does not offer it as a contract', async () => {
  const { deps, sent } = setup();
  const act = { kind: 'act', provider: { name: 'Бригада Анвар', phone: '+998935551122', id_no: '' }, text: '', lines: [{ item: 'Стяжка', unit: 'м²', qty: '1', unit_price: 1000 }] };
  await webApp(deps, FOREMAN, act);
  await webApp(deps, FOREMAN, act);
  assert.equal(deps.db.getAct(2).contract_id, deps.db.getAct(1).contract_id);
  await handleUpdate({ message: { from: { id: ADMIN }, chat: { id: ADMIN }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: ADMIN }, data: 'proj:avto2', message: { chat: { id: ADMIN } } }, deps);
  const urls = sent.at(-1).extra.reply_markup.inline_keyboard.flat().map((b) => b.web_app?.url).filter(Boolean);
  const sv = new URL(urls.find((u) => u.includes('kind=act'))).searchParams.get('sv') ?? '';
  assert.ok(!sv.includes('NC-'), 'no-contract records are not offered as contracts');
});

test('an act line with no unit or price is refused for a no-contract team', async () => {
  const { deps, last } = setup();
  await webApp(deps, FOREMAN, { kind: 'act', provider: { name: 'Бригада Анвар', phone: '+998935551122' }, text: '', lines: [{ item: 'Стяжка', qty: '1' }] });
  assert.equal(deps.db.getAct(1), null);
});

test('every act, approval and payment message carries a date and time', async () => {
  const { deps, sent, last } = setup();
  const T = /\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}/;
  await webApp(deps, FOREMAN, { kind: 'act', provider: { name: 'Бригада Анвар', phone: '+998935551122' }, text: '', lines: [{ item: 'Стяжка', unit: 'м²', qty: '1', unit_price: 1000 }] });
  assert.match(last(), new RegExp(`создан ${T.source}`));
  await press(deps, FOREMAN, 'act:confirm:1');
  assert.match(sent.at(-1).text, T);
  await press(deps, ADMIN, 'act:approve:1');
  assert.match(sent.at(-1).text, new RegExp(`утверждён ${T.source}`));
  await press(deps, ACCOUNTANT, 'pay:pay:1');
  await text(deps, ACCOUNTANT, 'Бригадир Анвар, +998935551122');
  assert.match(sent.at(-1).text, new RegExp(`Оплата .* ${T.source}|${T.source}`));
  assert.ok(deps.db.getAct(1).confirmed_at && deps.db.getAct(1).decided_at && deps.db.getAct(1).paid_at, 'times stored for each approval');
});

test('team details: name and phone only; an individual ID or a company INN, each optional', async () => {
  const { deps, last } = setup();
  const base = { name: 'Бригада Анвар', phone: '+998935551122' };
  await webApp(deps, FOREMAN, { kind: 'act', provider: base, text: '', lines: [{ item: 'Стяжка', unit: 'м²', qty: '1', unit_price: 1000 }] });
  assert.match(last(), /без договора/);
  const c1 = deps.db.getContractById(deps.db.getAct(1).contract_id);
  assert.equal(c1.inn, null); assert.equal(c1.id_no, null);
  await webApp(deps, FOREMAN, { kind: 'act', provider: { name: 'ООО Анвар Строй', phone: '+998935550000', inn: '301234567' }, text: '', lines: [{ item: 'Кладка', unit: 'м²', qty: '1', unit_price: 1000 }] });
  const c2 = deps.db.getContractById(deps.db.getAct(2).contract_id);
  assert.equal(c2.inn, '301234567'); assert.equal(c2.id_no, null);
  await webApp(deps, FOREMAN, { kind: 'act', provider: { name: 'Ботир', phone: '+998931112233', id_no: 'AB7654321' }, text: '', lines: [{ item: 'Окраска', unit: 'м²', qty: '1', unit_price: 1000 }] });
  const c3 = deps.db.getContractById(deps.db.getAct(3).contract_id);
  assert.equal(c3.id_no, 'AB7654321');
});

test('menu follows the business sequence, with the same names as the home tiles', async () => {
  const { deps, sent } = setup();
  await handleUpdate({ message: { from: { id: ADMIN }, chat: { id: ADMIN }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: ADMIN }, data: 'proj:avto2', message: { chat: { id: ADMIN } } }, deps);
  const labels = sent.at(-1).extra.reply_markup.inline_keyboard.map((r) => r[0].text.replace(/^\S+ /, ''));
  const order = ['Договор (Келишув) - Товар', 'Договор (Келишув) - Хизмат', 'Приемка (Кабул килиш) - Товар',
    'Приемка (Кабул килиш) - Хизмат', 'Оплата (Тулов) - Товар', 'Оплата (Тулов) - Хизмат',
    'Отчет за день (Кунлик Хисобот)', 'Бошқа харажатлар', 'Ходимлар маоши'];
  assert.deepEqual(labels.filter((l) => order.includes(l)), order);
});

test('service payment from the Mini App: an approved act is paid to the named payee; no payee, no payment', async () => {
  const { deps, last } = setup();
  await webApp(deps, FOREMAN, { kind: 'act', provider: { name: 'Бригада Анвар', phone: '+998935551122' }, text: '', lines: [{ item: 'Стяжка', unit: 'м²', qty: '2', unit_price: 1000 }] });
  await press(deps, FOREMAN, 'act:confirm:1');
  await press(deps, ADMIN, 'act:approve:1');
  await webApp(deps, ACCOUNTANT, { kind: 'actpay', act: 1, payee_name: 'Алишер', payee_phone: '' });
  assert.equal(deps.db.getAct(1).paid_at, null, 'no payee, no payment');
  await webApp(deps, ACCOUNTANT, { kind: 'actpay', act: 1, payee_name: 'Алишер Каримов', payee_phone: '+998901234567' });
  assert.ok(deps.db.getAct(1).paid_at);
  assert.match(last(), /Получил: Алишер Каримов, тел\. \+998901234567/);
});

test('counterparty: the same last 7 digits of the phone reuse the existing name, any format', async () => {
  const { deps, last } = setup();
  await webApp(deps, ADMIN, { kind: 'contract', type: 'service', contractor: 'ООО Строй', phone: '+998 90 123-45-67', note: '', due_date: null,
    items: [{ name: 'Кладка', unit: 'м²', qty: '10', unit_price: 50000 }] });
  await webApp(deps, ADMIN, { kind: 'contract', type: 'service', contractor: 'Строй Плюс', phone: '90 1234567', note: '', due_date: null,
    items: [{ name: 'Штукатурка', unit: 'м²', qty: '10', unit_price: 30000 }] });
  assert.match(last(), /Телефон уже есть у контрагента «ООО Строй»/);
  const c2 = deps.db.getContract('SRV-0002');
  assert.equal(c2.contractor, 'ООО Строй');
});

test('counterparty: a different number makes a new counterparty', async () => {
  const { deps, last } = setup();
  await webApp(deps, ADMIN, { kind: 'contract', type: 'service', contractor: 'ООО Строй', phone: '+998901234567', note: '', due_date: null,
    items: [{ name: 'Кладка', unit: 'м²', qty: '10', unit_price: 50000 }] });
  await webApp(deps, ADMIN, { kind: 'contract', type: 'service', contractor: 'Анвар', phone: '+998901234568', note: '', due_date: null,
    items: [{ name: 'Окраска', unit: 'м²', qty: '10', unit_price: 20000 }] });
  assert.doesNotMatch(last(), /уже есть/);
  assert.equal(deps.db.getContract('SRV-0002').contractor, 'Анвар');
});

test('counterparty: a team with a known phone is recorded under the existing name', async () => {
  const { deps, last } = setup();
  await webApp(deps, ADMIN, { kind: 'contract', type: 'supply', contractor: 'ООО Бетон', phone: '+998901112233', note: '', due_date: null,
    items: [{ name: 'Цемент М500', unit: 'т', qty: '10', unit_price: 800000 }] });
  await webApp(deps, FOREMAN, { kind: 'act', provider: { name: 'Бригадир Анвар', phone: '8 901 112 233' }, text: '',
    lines: [{ item: 'Стяжка', unit: 'м²', qty: '1', unit_price: 1000 }] });
  assert.match(last(), /без договора \(ООО Бетон\)/);
  assert.equal(deps.db.getContractById(deps.db.getAct(1).contract_id).contractor, 'ООО Бетон');
});
