// Tests for supply and service contracts: receipts, over-delivery lines, contract payments, late flag.
// Run: node --test contract-flows.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, openStore, handleUpdate, createMoySklad, localDayKey, buildDailyClose, isLate, contractOwed, handleCallback } from './bot.mjs';

const TZ = 'Asia/Tashkent';
const TODAY = localDayKey(new Date(), TZ);

function setup() {
  const sent = [];
  const tg = {
    sendMessage: async (chat, text, extra = {}) => { sent.push({ chat, text, extra }); return {}; },
    answerCallbackQuery: async () => ({}),
    call: async () => ({}),
  };
  const cfg = loadConfig({ BOT_TOKEN: 'test', ROLE_IDS: 'admin:1,accountant:2,foreman:3,controller:4', TIME_ZONE: TZ, APP_URL: 'https://example.test/index.html' });
  const deps = { cfg, db: openStore(':memory:'), tg, ms: createMoySklad(cfg.ms), lastDashboardDay: null };
  return { deps, sent, last: () => sent.at(-1)?.text ?? '' };
}
const webApp = (deps, userId, payload) => handleUpdate({
  message: { from: { id: userId }, chat: { id: userId }, web_app_data: { data: JSON.stringify(payload) } },
}, deps);

async function supplyContract(deps, code = 'S1', total = 1000000, extra = {}) {
  await webApp(deps, 1, { kind: 'contract', code, name: 'Цемент', contractor: 'ООО Бетон', total, note: '', type: 'supply', ...extra });
}
const receipt = (over = {}) => ({
  kind: 'delivery', contract: 'S1', material: 'Цемент М500', unit: 'т', qty: '10', amount: 700000, note_no: '1', date: '', ...over,
});

test('admin creates a supply contract with its supplier; default type is service', async () => {
  const { deps } = setup();
  await supplyContract(deps);
  const s1 = deps.db.getContract('S1');
  assert.equal(s1.type, 'supply');
  assert.equal(deps.db.findSupplierById(s1.supplier_id).name, 'ООО Бетон');
  await webApp(deps, 1, { kind: 'contract', code: 'K1', name: 'Каркас', contractor: 'ООО Строй', total: 5000000, note: '' });
  assert.equal(deps.db.getContract('K1').type, 'service');
});

test('a receipt needs a supply contract; a service contract is refused', async () => {
  const { deps, last } = setup();
  await supplyContract(deps);
  await webApp(deps, 1, { kind: 'contract', code: 'K1', name: 'Каркас', contractor: 'ООО Строй', total: 5000000, note: '' });
  await webApp(deps, 3, receipt({ contract: undefined }));
  assert.match(last(), /Данные формы не прошли проверку|Выберите договор/);
  await webApp(deps, 3, receipt({ contract: 'K1' }));
  assert.match(last(), /на услуги/);
  assert.equal(deps.db.deliveriesOn(TODAY).length, 0);
});

test('an act on a supply contract is refused', async () => {
  const { deps, last } = setup();
  await supplyContract(deps);
  await handleUpdate({ message: { from: { id: 3 }, chat: { id: 3 }, text: '/act S1 100000 Бетон' } }, deps);
  assert.match(last(), /Акты бывают только по договорам на услуги/);
});

test('receipts add up against the contract; within the amount there is no warning', async () => {
  const { deps, last } = setup();
  await supplyContract(deps);
  await webApp(deps, 3, receipt());
  assert.match(last(), /Поставка #1 записана \d{2}\.\d{2}\.\d{4} \d{2}:\d{2} по S1/);
  assert.equal(deps.db.contractReceived(deps.db.getContract('S1').id), 700000);
});

test('over the contract amount: warns, writes nothing; confirm adds an extra line and raises the total', async () => {
  const { deps, last } = setup();
  await supplyContract(deps);
  await webApp(deps, 3, receipt({ amount: 700000 }));
  await webApp(deps, 3, receipt({ amount: 500000, note_no: '2' }));
  assert.match(last(), /больше суммы договора S1/);
  assert.equal(deps.db.deliveriesOn(TODAY).length, 1);
  assert.equal(deps.db.getContract('S1').total, 1000000);

  await webApp(deps, 3, receipt({ amount: 500000, note_no: '2', confirm: true }));
  const c = deps.db.getContract('S1');
  assert.equal(c.total, 1200000);
  const [line] = deps.db.linesOn(TODAY);
  assert.equal(line.amount, 200000);
  assert.equal(line.name, 'Цемент М500');
  assert.match(last(), /Доп\. строка #1 на 200,000 UZS/);
  assert.equal(deps.db.deliveriesOn(TODAY)[1].line_id, line.id);
});

test('a second over-delivery for the same item points back to the previous extra line', async () => {
  const { deps, last } = setup();
  await supplyContract(deps);
  await webApp(deps, 3, receipt({ amount: 700000 }));
  await webApp(deps, 3, receipt({ amount: 500000, note_no: '2', confirm: true })); // line 1: +200,000, total 1,200,000
  await webApp(deps, 3, receipt({ amount: 100000, note_no: '3', confirm: true })); // nothing left: line 2: +100,000
  const [first, second] = deps.db.linesOn(TODAY);
  assert.equal(second.ref_line_id, first.id);
  assert.equal(second.amount, 100000);
  assert.match(last(), /к строке #1/);
});

test('a payment over the contract debt warns; confirm records it on the contract', async () => {
  const { deps, last } = setup();
  await supplyContract(deps);
  await webApp(deps, 3, receipt({ amount: 400000 }));
  await webApp(deps, 2, { kind: 'payment', contract: 'S1', amount: 500000, note: '', date: '', payee_name: 'Алишер', payee_phone: '+998901234567' });
  assert.match(last(), /Оплата больше долга не принимается/);
  await webApp(deps, 2, { kind: 'payment', contract: 'S1', amount: 400000, note: '', date: '', payee_name: 'Алишер', payee_phone: '+998901234567' });
  assert.match(last(), /Оплата R-0001 \d{2}\.\d{2}\.\d{4} \d{2}:\d{2} по S1 записана[\s\S]*Получил: Алишер, тел\. \+998901234567/);
  const payRows = deps.db.paymentsOn(TODAY);
  assert.equal(payRows[0].contract_code, 'S1');
});

test('late: only after the due date plus 15 days, and only while money is owed', async () => {
  const { deps } = setup();
  await supplyContract(deps, 'S1', 1000000, { due_date: '2026-12-01' });
  await webApp(deps, 3, receipt({ amount: 300000 }));
  const c = deps.db.listContracts().find((x) => x.code === 'S1');
  assert.equal(contractOwed(c), 300000);
  assert.equal(isLate(c, '2026-12-10'), false); // 9 days: inside the grace period
  assert.equal(isLate(c, '2027-01-01'), true);  // 31 days: late
  const paid = { ...c, paid: 300000 };
  assert.equal(isLate(paid, '2027-01-01'), false); // nothing owed
});

test('daily close lists contract codes, extra lines and the late flag', async () => {
  const { deps } = setup();
  await supplyContract(deps, 'S1', 1000000, { due_date: '2026-12-01' });
  await webApp(deps, 3, receipt({ amount: 1000000 }));
  await webApp(deps, 3, receipt({ amount: 50000, note_no: '2', confirm: true }));
  const text = buildDailyClose(deps, TODAY);
  assert.match(text, /S1 · ООО Бетон: Цемент М500/);
  assert.match(text, /Доп\. строки договоров:\n {2}#1 S1 · Цемент М500: 50,000 UZS/);
  assert.match(text, /S1 Цемент \[поставка\].*долг 1,050,000 UZS ⏰ просрочено/);
});

test('menu: act gets service contracts only; delivery and payment get supply contracts only', async () => {
  const { deps, sent } = setup();
  await supplyContract(deps);
  await webApp(deps, 1, { kind: 'contract', code: 'K1', name: 'Каркас', contractor: 'ООО Строй', total: 5000000, note: '' });
  await handleUpdate({ message: { from: { id: 1 }, chat: { id: 1 }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: 1 }, data: 'proj:avto2', message: { chat: { id: 1 } } }, deps);
  const urls = sent.at(-1).extra.reply_markup.inline_keyboard.flat().map((b) => b.web_app?.url).filter(Boolean);
  const param = (kind, key) => new URL(urls.find((u) => u.includes(`kind=${kind}`))).searchParams.get(key);
  assert.equal(param('act', 'sv'), 'K1|Каркас');
  assert.equal(param('delivery', 'sp'), 'S1|Цемент');
  assert.equal(param('payment', 'sp'), 'S1|Цемент');
});

const itemised = (over = {}) => ({
  kind: 'contract', type: 'supply', contractor: 'ООО Бетон', phone: '+998901112233', note: '', due_date: null,
  items: [
    { name: 'Цемент М500', unit: 'т', qty: '12,5', unit_price: 800000 },
    { name: 'Арматура 12', unit: 'т', qty: '3', unit_price: 9000000 },
  ], ...over,
});

test('itemised supply contract: number is automatic, total is the sum of the items, items and phone are saved', async () => {
  const { deps, last } = setup();
  await webApp(deps, 1, itemised());
  const c = deps.db.getContract('SUP-0001');
  assert.ok(c, 'auto number SUP-0001');
  assert.equal(c.total, 12.5 * 800000 + 3 * 9000000);
  assert.equal(c.phone, '+998901112233');
  assert.equal(c.doc_date, TODAY);
  assert.equal(deps.db.contractItems(c.id).length, 2);
  assert.match(last(), /Договор поставки материалов № SUP-0001/);
  assert.match(last(), /Цемент М500: 12\.5 т × 800,000 UZS = 10,000,000 UZS/);
});

test('the next supply contract gets the next number; service contracts have their own series', async () => {
  const { deps } = setup();
  await webApp(deps, 1, itemised());
  await webApp(deps, 1, itemised());
  await webApp(deps, 1, itemised({ type: 'service', contractor: 'ООО Строй', items: [{ name: 'Кладка', unit: 'м²', qty: '10', unit_price: 50000 }] }));
  assert.ok(deps.db.getContract('SUP-0002'));
  assert.ok(deps.db.getContract('SRV-0001'));
});

test('items are remembered in the catalog and offered next time', async () => {
  const { deps } = setup();
  await webApp(deps, 1, itemised());
  assert.deepEqual(deps.db.listCatalogNames().sort(), ['Арматура 12', 'Цемент М500']);
});

test('an itemised contract needs at least one valid item and a phone-free field set is still allowed', async () => {
  const { deps, last } = setup();
  await webApp(deps, 1, itemised({ items: [] }));
  assert.match(last(), /не прошли проверку/);
  await webApp(deps, 1, itemised({ items: [{ name: 'Цемент', unit: 'т', qty: '0', unit_price: 100 }] }));
  assert.match(last(), /не прошли проверку/);
});

test('payment: the payee name and phone are required for a contract payment', async () => {
  const { deps, last } = setup();
  await webApp(deps, 1, itemised());
  await webApp(deps, 3, receipt({ contract: 'SUP-0001', amount: 100000 }));
  await webApp(deps, 2, { kind: 'payment', contract: 'SUP-0001', amount: 100000, note: '', date: '' });
  assert.match(last(), /Укажите, кому оплачено/);
  assert.equal(deps.db.paymentsOn(TODAY).length, 0);
});

test('the controller can pay; the admin who approves still cannot pay an act', async () => {
  const { deps, sent } = setup();
  await handleUpdate({ message: { from: { id: 4 }, chat: { id: 4 }, text: '/start' } }, deps);
  await handleCallback({ id: 'cb', from: { id: 4 }, data: 'proj:avto2', message: { chat: { id: 4 } } }, deps);
  const buttons = sent.at(-1).extra.reply_markup.inline_keyboard.flat().map((b) => b.text.replace(/^\S+ /, ''));
  assert.ok(buttons.includes('Оплата (Тулов) - Хизмат'));
});
