// Tests for the project picker, the 4-digit project codes, and the project tag on every form.
// Run: node --test projects.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, openStore, parseWebAppData, handleUpdate, handleCallback, createMoySklad, localDayKey } from './bot.mjs';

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
    BOT_TOKEN: 'test', ROLE_IDS: 'admin:1,accountant:2,foreman:3', TIME_ZONE: TZ,
    APP_URL: 'https://example.test/index.html', PROJECT_CODES: 'ckd:1234,nanay:5678,charger:9012',
  });
  const deps = { cfg, db: openStore(':memory:'), tg, ms: createMoySklad(cfg.ms), lastDashboardDay: null };
  return { deps, sent };
}
const text = (deps, id, t) => handleUpdate({ message: { from: { id }, chat: { id }, text: t } }, deps);
const press = (deps, id, data) => handleCallback({ id: 'cb', from: { id }, data, message: { chat: { id } } }, deps);
const webApp = (deps, id, payload) => handleUpdate({
  message: { from: { id }, chat: { id }, web_app_data: { data: JSON.stringify(payload) } },
}, deps);
const rows = (sent) => sent.at(-1).extra.reply_markup.inline_keyboard;
const labels = (sent) => rows(sent).flat().map((b) => b.text);

test('first page lists the four projects, each with its own colour', async () => {
  const { deps, sent } = setup();
  await text(deps, 1, '/start');
  const btns = rows(sent).flat();
  assert.equal(btns.length, 4);
  assert.deepEqual(btns.map((b) => b.callback_data), ['proj:avto2', 'proj:ckd', 'proj:nanay', 'proj:charger']);
  assert.deepEqual(btns.map((b) => b.style ?? 'none'), ['primary', 'success', 'danger', 'none']);
});

test('2 avtosalon opens without a code', async () => {
  const { deps, sent } = setup();
  await press(deps, 1, 'proj:avto2');
  assert.ok(labels(sent).some((t) => t.includes('Приемка (Кабул килиш) - Товар')));
});

test('other projects ask for a code; a wrong code is refused, the right one opens the project', async () => {
  const { deps, sent } = setup();
  await press(deps, 1, 'proj:ckd');
  assert.match(sent.at(-1).text, /4-значный код/);
  await text(deps, 1, '0000');
  assert.match(sent.at(-1).text, /Код неверный/);
  await text(deps, 1, '1234');
  assert.match(sent.at(-1).text, /CKD qurilishi/);
});

test('a project whose code is not configured cannot open', async () => {
  const { deps, sent } = setup();
  deps.cfg.projectCodes.delete('nanay');
  await press(deps, 1, 'proj:nanay');
  assert.match(sent.at(-1).text, /не задан/);
});

test('a code is only asked for the project chosen; /start cancels the wait', async () => {
  const { deps, sent } = setup();
  await press(deps, 1, 'proj:charger');
  await text(deps, 1, '/start');
  await text(deps, 1, '9012');
  assert.equal(sent.at(-1).extra.reply_markup.inline_keyboard.flat().length, 4);
});

test('project buttons carry the project key and colour into the Mini App link', async () => {
  const { deps, sent } = setup();
  await press(deps, 1, 'proj:avto2');
  const url = new URL(rows(sent).flat().find((b) => b.web_app).web_app.url);
  assert.equal(url.searchParams.get('pj'), 'avto2');
  assert.equal(url.searchParams.get('pc'), '#2f6fd0');
});

test('project menu shows only that project contracts', async () => {
  const { deps, sent } = setup();
  await webApp(deps, 1, { kind: 'contract', pj: 'ckd', code: 'C1', name: 'Цех', contractor: 'ООО А', total: 1000000, note: '' });
  await webApp(deps, 1, { kind: 'contract', pj: 'avto2', code: 'K1', name: 'Шоурум', contractor: 'ООО Б', total: 1000000, note: '' });
  await press(deps, 1, 'menu:contracts:ckd');
  assert.match(sent.at(-1).text, /C1/);
  assert.doesNotMatch(sent.at(-1).text, /K1/);
});

test('a contract form saves the project it was sent from', async () => {
  const { deps } = setup();
  await webApp(deps, 1, { kind: 'contract', pj: 'nanay', code: 'N1', name: 'Блок', contractor: 'ООО В', total: 500000, note: '' });
  assert.equal(deps.db.getContract('N1').project, 'nanay');
});

test('a form cannot touch a contract of another project', async () => {
  const { deps, sent } = setup();
  await webApp(deps, 1, { kind: 'contract', pj: 'ckd', code: 'C1', name: 'Цех', contractor: 'ООО А', total: 1000000, note: '' });
  await webApp(deps, 1, { kind: 'expense', pj: 'avto2', code: 'C1', amount: 1000, text: 'Кабель' });
  assert.match(sent.at(-1).text, /относится к проекту «CKD qurilishi»/);
  assert.equal(deps.db.listContracts().find((c) => c.code === 'C1').paid, 0);
});

test('an unknown project key is refused by the parser', () => {
  assert.equal(parseWebAppData(JSON.stringify({ kind: 'expense', pj: 'xyz', code: 'K1', amount: 1, text: 'a' }), TODAY), null);
});

test('PROJECT_CODES must be 4 digits for a known project', () => {
  assert.throws(() => loadConfig({ BOT_TOKEN: 't', PROJECT_CODES: 'ckd:12' }));
  assert.throws(() => loadConfig({ BOT_TOKEN: 't', PROJECT_CODES: 'foo:1234' }));
});

test('salary form: accountant saves a staff salary for the project; foreman is refused', async () => {
  const { deps, sent } = setup();
  await webApp(deps, 2, { kind: 'salary', pj: 'ckd', text: 'Азизов Шавкат, январь', amount: '4 500 000' });
  assert.match(sent.at(-1).text, /Ходим маоши #1 ёзилди/);
  const saved = deps.db.listSalaries();
  assert.equal(saved.length, 1);
  assert.deepEqual([saved[0].project, saved[0].staff, saved[0].amount], ['ckd', 'Азизов Шавкат, январь', 4500000]);
  await webApp(deps, 3, { kind: 'salary', text: 'Кимдир', amount: '100' });
  assert.match(sent.at(-1).text, /Нет доступа/);
  assert.equal(deps.db.listSalaries().length, 1);
});

test('salary tile is on the project home for accountant, not for foreman', async () => {
  const { deps, sent } = setup();
  await press(deps, 2, 'proj:avto2');
  const urls = rows(sent).flat().map((b) => b.web_app?.url).filter(Boolean);
  assert.ok(urls.some((u) => u.includes('kind=salary')));
  await press(deps, 3, 'proj:avto2');
  assert.ok(!rows(sent).flat().some((b) => b.web_app?.url?.includes('kind=salary')));
});

test('electricity, water and internet expenses carry their category into the description', () => {
  const base = { kind: 'expense', code: 'K1', amount: '250 000', text: 'Март' };
  assert.equal(parseWebAppData(JSON.stringify({ ...base, cat: 'electricity' }), TODAY).text, 'Электр энергия: Март');
  assert.equal(parseWebAppData(JSON.stringify({ ...base, cat: 'water' }), TODAY).text, 'Сув: Март');
  assert.equal(parseWebAppData(JSON.stringify({ ...base, cat: 'internet' }), TODAY).text, 'Интернет: Март');
  assert.equal(parseWebAppData(JSON.stringify({ ...base, cat: 'rent' }), TODAY), null);
  assert.equal(parseWebAppData(JSON.stringify({ ...base }), TODAY).text, 'Март');
});
