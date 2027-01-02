// Avtosalon control bot: single-file build. Run with: node bot.mjs
// Needs Node 22.13 or newer. No npm install required.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---- src/config.js ----
const ROLES = new Set(['admin', 'accountant', 'foreman', 'controller']);

// ROLE_IDS="admin:111,foreman:222,accountant:333"
function parseRoles(s) {
  const map = new Map();
  for (const part of s.split(',').map((x) => x.trim()).filter(Boolean)) {
    const [role, id] = part.split(':').map((x) => x.trim());
    if (!ROLES.has(role) || !/^\d+$/.test(id ?? '')) throw new Error(`Bad ROLE_IDS entry: "${part}"`);
    map.set(Number(id), role);
  }
  return map;
}

// Projects on the first page. Each has its own colour (Bot API 9.4 "style": primary = blue,
// success = green, danger = red, none = grey) and emoji, so a tile is never taken for another project's.
// Only the first project opens without a code. The others need a 4-digit code from PROJECT_CODES.
const PROJECTS = [
  { key: 'avto2', name: '2 avtosalon qurilishi', emoji: '🔵', style: 'primary', hex: '#2f6fd0', needsCode: false },
  { key: 'ckd', name: 'CKD qurilishi', emoji: '🟢', style: 'success', hex: '#3f8f4e', needsCode: true },
  { key: 'nanay', name: 'Nanay Project', emoji: '🔴', style: 'danger', hex: '#b8423a', needsCode: true },
  { key: 'charger', name: 'Charger Stations', emoji: '⚪', style: null, hex: '#6b7280', needsCode: true },
];
const DEFAULT_PROJECT = 'avto2';
const projectByKey = (key) => PROJECTS.find((p) => p.key === key) ?? null;

// PROJECT_CODES="ckd:1234,nanay:5678,charger:9012"
function parseProjectCodes(s) {
  const map = new Map();
  for (const part of (s || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const [key, code] = part.split(':').map((x) => x.trim());
    if (!projectByKey(key) || !/^\d{4}$/.test(code ?? '')) throw new Error(`Bad PROJECT_CODES entry: "${part}"`);
    map.set(key, code);
  }
  return map;
}

function loadConfig(env = process.env) {
  if (!env.BOT_TOKEN) throw new Error('BOT_TOKEN is required');
  return {
    projectCodes: parseProjectCodes(env.PROJECT_CODES || ''),
    botToken: env.BOT_TOKEN,
    dbPath: env.DB_PATH || './data/app.db',
    currency: env.CURRENCY || 'UZS',
    timeZone: env.TIME_ZONE || 'Asia/Tashkent',
    dashboardHour: Number(env.DASHBOARD_HOUR ?? 18), // local hour for the daily post
    appUrl: env.APP_URL || '', // https URL of the Mini App (mini-app/index.html), optional
    weeklyDay: env.WEEKLY_DAY || 'Sat', // day of the weekly summary (en short name: Mon, Tue, ... Sun)
    roles: parseRoles(env.ROLE_IDS || ''),
    ms: {
      token: env.MS_TOKEN || '',
      baseUrl: env.MS_BASE_URL || 'https://api.moysklad.ru/api/remap/1.2',
      organizationName: env.MS_ORGANIZATION || '',
      expenseItemName: env.MS_EXPENSE_ITEM || '',
      docType: env.MS_DOC_TYPE || 'paymentout', // or 'cashout'
      applicable: (env.MS_APPLICABLE || 'true') === 'true',
      timeZone: env.TIME_ZONE || 'Asia/Tashkent',
    },
  };
}
// ---- src/domain.js ----
// Pure business rules. No I/O, so they are easy to test.

const PERMS = {
  admin: new Set(['contract.create', 'contract.propose', 'budget.set', 'act.submit', 'act.approve', 'expense.add', 'salary.add', 'sync.retry', 'view',
    'delivery.add', 'payment.add', 'close.day']),
  accountant: new Set(['contract.propose', 'expense.add', 'salary.add', 'view', 'payment.add', 'close.day']),
  foreman: new Set(['act.submit', 'act.confirm', 'view', 'delivery.add']),
  // Controller (Shavkat): may propose a contract; it stays pending until an admin approves it.
  controller: new Set(['contract.propose', 'view', 'payment.add']),
};

function can(role, perm) {
  return PERMS[role]?.has(perm) ?? false;
}

// Whole currency units only (UZS has no practical minor unit for site work).
function parseAmount(s) {
  if (typeof s !== 'string') return null;
  const clean = s.replace(/[\s,_]/g, '');
  if (!/^\d+$/.test(clean)) return null;
  const n = Number(clean);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function isValidCode(code) {
  return /^[A-Z0-9-]{1,20}$/.test(code);
}

// "/contract add CODE | Name | Contractor | Total"
function parseContractArgs(args) {
  const parts = args.split('|').map((p) => p.trim());
  if (parts.length !== 4) return null;
  const [rawCode, name, contractor, rawTotal] = parts;
  const code = rawCode.toUpperCase();
  const total = parseAmount(rawTotal);
  if (!isValidCode(code) || !name || !contractor || total === null) return null;
  return { code, name, contractor, total };
}

// "CODE Amount Text..." used by /act and /expense
function parseEntryArgs(args) {
  const m = args.trim().match(/^(\S+)\s+(\S+)\s+([\s\S]+)$/);
  if (!m) return null;
  const code = m[1].toUpperCase();
  const amount = parseAmount(m[2]);
  const text = m[3].trim();
  if (!isValidCode(code) || amount === null || !text) return null;
  return { code, amount, text };
}

// Expense categories from the Mini App tiles. The category is written in front of the description.
const EXPENSE_CATS = { electricity: 'Электр энергия', water: 'Сув', internet: 'Интернет' };

// Staff salary from the Mini App: staff name and month in the text, amount in whole UZS.
function parseSalaryData(d) {
  const staff = cleanText(d.text, 200);
  const amount = parseAmount(String(d.amount ?? ''));
  if (!staff || amount === null) return null;
  return { kind: 'salary', staff, amount };
}

// Mini App payload: {"kind":"act"|"expense","code":"K1","amount":400000,"text":"Concrete"}
// Returns a clean object, or null when anything is missing or wrong.
// Trimmed text, or null when empty or longer than max.
function cleanText(v, max) {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\s+/g, ' ').trim();
  return t && t.length <= max ? t : null;
}

// Quantity with up to 3 decimals. Accepts "12,5" and "12.5".
function parseQty(s) {
  if (typeof s !== 'string' && typeof s !== 'number') return null;
  const clean = String(s).trim().replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,3})?$/.test(clean)) return null;
  const n = Number(clean);
  return n > 0 && n <= 1e9 ? n : null;
}

// Delivery note numbers: letters, digits, space . / _ - (max 40 chars).
const NOTE_RE = /^[\p{L}\p{N}][\p{L}\p{N} ./_-]{0,39}$/u;

function dayDiff(a, b) { // whole days from a to b
  return (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;
}

// Entry day: empty means today. Otherwise YYYY-MM-DD, from 30 days back up to today.
function checkDay(v, todayKey) {
  if (v === undefined || v === null || v === '') return todayKey;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) return null;
  const back = dayDiff(v, todayKey);
  return back >= 0 && back <= 30 ? v : null;
}

function parseDeliveryData(d, todayKey) {
  const contract = typeof d.contract === 'string' && d.contract.trim() ? d.contract.trim().toUpperCase() : null;
  const supplier = d.supplier ? cleanText(d.supplier, 80) : null; // optional: a contract names the supplier
  const material = cleanText(d.material, 80);
  const analog = d.analog ? cleanText(d.analog, 80) : null;
  const unit = d.unit ? cleanText(d.unit, 10) : '';
  const qty = parseQty(d.qty);
  const amount = parseAmount(String(d.amount ?? ''));
  const noteNo = typeof d.note_no === 'string' && NOTE_RE.test(d.note_no.trim()) ? d.note_no.trim() : null;
  const day = checkDay(d.date, todayKey);
  const note = d.note ? cleanText(d.note, 300) : '';
  if ((!supplier && !contract) || !material || qty === null || amount === null || !noteNo || day === null || note === null) return null;
  if (d.analog && !analog) return null;
  if (unit === null) return null;
  return { kind: 'delivery', contract, supplier, material, analog, unit, qty, amount, note_no: noteNo, date: day, note, confirm: d.confirm === true };
}

// New contract from the Mini App form. Role and approval rules are applied in saveContract, not here.
function parseContractData(d) {
  const contractor = cleanText(d.contractor, 200);
  const note = d.note ? cleanText(d.note, 300) : '';
  const phone = d.phone ? cleanText(d.phone, 30) : null;
  if (d.type !== undefined && !['service', 'supply'].includes(d.type)) return null;
  const type = d.type === 'supply' ? 'supply' : 'service';
  const due = d.due_date ? String(d.due_date) : '';
  const dueOk = due === '' || (/^\d{4}-\d{2}-\d{2}$/.test(due) && !Number.isNaN(Date.parse(`${due}T00:00:00Z`)));
  if (!contractor || note === null || phone === undefined || !dueOk) return null;
  if (Array.isArray(d.items)) {
    // Itemised: number is automatic, total is the sum of the items.
    const items = d.items.map(parseItem);
    if (!items.length || items.some((it) => it === null)) return null;
    const code = typeof d.code === 'string' && d.code.trim() ? d.code.trim().toUpperCase() : '';
    if (code && !isValidCode(code)) return null;
    const name = cleanText(items.map((i) => i.name).join(', '), 200);
    if (!name) return null;
    const total = items.reduce((sum, i) => sum + i.amount, 0);
    return { kind: 'contract', code, name, contractor, total, note, type, due_date: due || null, phone, items };
  }
  const code = typeof d.code === 'string' ? d.code.trim().toUpperCase() : '';
  const name = cleanText(d.name, 200);
  const total = parseAmount(String(d.total ?? ''));
  if (!isValidCode(code) || !name || total === null) return null;
  return { kind: 'contract', code, name, contractor, total, note, type, due_date: due || null, phone, items: null };
}

// One contract item: name, unit, quantity (up to 3 decimals), unit price (whole UZS). Amount is computed.
function parseItem(it) {
  if (!it || typeof it !== 'object') return null;
  const name = cleanText(it.name, 80);
  const unit = cleanText(it.unit, 10);
  const qty = parseQty(it.qty);
  const price = parseAmount(String(it.unit_price ?? ''));
  if (!name || !unit || qty === null || price === null) return null;
  return { name, unit, qty, unit_price: price, amount: Math.round(qty * price) };
}

// Receipt lot: one delivery note, several items. Price comes from the contract, so only name and quantity are sent.
// Payment of an approved service act from the Mini App: act id and the payee's name and phone (both required).
function parseActPayment(d) {
  const actId = Number(d.act);
  const name = cleanText(d.payee_name, 80);
  const phone = d.payee_phone ? cleanText(d.payee_phone, 30) : null;
  if (!Number.isInteger(actId) || actId <= 0 || !name || !phone || (phone.match(/\d/g) ?? []).length < 7) return null;
  return { kind: 'actpay', act: actId, payee_name: name, payee_phone: phone };
}

// Framework supply contract: unit prices only, no volume. Quantity is not part of the price list.
function parseFrameworkItem(it) {
  if (!it || typeof it !== 'object') return null;
  const name = cleanText(it.name, 80);
  const unit = cleanText(it.unit, 10);
  const price = parseAmount(String(it.unit_price ?? ''));
  if (!name || !unit || price === null || price <= 0) return null;
  return { name, unit, qty: 0, unit_price: price, amount: 0 };
}

// A supplier created on the receiving page: name, phone and a framework price list. Waits for admin approval.
function parseNewSupplier(d) {
  const ns = d.new_supplier;
  if (!ns || typeof ns !== 'object' || !Array.isArray(ns.items) || !ns.items.length || ns.items.length > 50) return null;
  const name = cleanText(ns.name, 200);
  const phone = ns.phone ? cleanText(ns.phone, 30) : null;
  const items = ns.items.map(parseFrameworkItem);
  if (!name || phone === null || items.some((it) => it === null)) return null;
  const itemName = cleanText(items.map((i) => i.name).join(', '), 200);
  return { kind: 'supplier_contract', type: 'supply', name: itemName, contractor: name, total: 0, note: '', phone,
    due_date: null, items, from_receipt: true };
}

function parseReceiptLot(d, todayKey) {
  const contract = typeof d.contract === 'string' && d.contract.trim() ? d.contract.trim().toUpperCase() : null;
  const noteNo = typeof d.note_no === 'string' && NOTE_RE.test(d.note_no.trim()) ? d.note_no.trim() : null;
  const day = checkDay(d.date, todayKey);
  const note = d.note ? cleanText(d.note, 300) : '';
  if (!contract || !noteNo || day === null || note === null) return null;
  if (!Array.isArray(d.items) || !d.items.length || d.items.length > 50) return null;
  const items = d.items.map(parseLineItem);
  if (items.some((it) => it === null)) return null;
  return { kind: 'delivery', lot: true, contract, note_no: noteNo, date: day, note, items, confirm: d.confirm === true };
}

// Work act with several lines: contract, lines (name and quantity), optional remark.
function parseActLines(d) {
  if (d.provider && typeof d.provider === 'object') return parseNoContractAct(d);
  const code = typeof d.code === 'string' ? d.code.trim().toUpperCase() : '';
  const text = d.text ? cleanText(d.text, 200) : '';
  if (!isValidCode(code) || text === null) return null;
  if (!Array.isArray(d.lines) || !d.lines.length || d.lines.length > 50) return null;
  const lines = d.lines.map(parseLineItem);
  if (lines.some((l) => l === null)) return null;
  return { kind: 'act', lines: true, code, text, items: lines };
}

// Act for a team with no contract: provider details and lines with their own unit and price.
function parseNoContractAct(d) {
  const pv = d.provider;
  const name = cleanText(pv.name, 200);
  const phone = pv.phone ? cleanText(pv.phone, 30) : null;
  // Both are optional: INN for a company, ID number for a person. Many suppliers work as individuals.
  const inn = pv.inn ? cleanText(pv.inn, 20) : null;
  const idNo = pv.id_no ? cleanText(pv.id_no, 60) : null;
  if (inn === undefined || idNo === undefined) return null;
  const text = d.text ? cleanText(d.text, 200) : '';
  if (!name || !phone || text === null) return null;
  if (!Array.isArray(d.lines) || !d.lines.length || d.lines.length > 50) return null;
  const items = d.lines.map((l) => {
    if (!l || typeof l !== 'object') return null;
    const item = cleanText(l.item, 80);
    const unit = cleanText(l.unit, 10);
    const qty = parseQty(l.qty);
    const price = parseAmount(String(l.unit_price ?? ''));
    if (!item || !unit || qty === null || price === null || price <= 0) return null;
    return { item, unit, qty, unit_price: price };
  });
  if (items.some((it) => it === null)) return null;
  return { kind: 'act', lines: true, noContract: true, provider: { name, phone, inn, id_no: idNo }, text, items };
}

function parseLineItem(it) {
  if (!it || typeof it !== 'object') return null;
  const name = cleanText(it.item, 80);
  const qty = parseQty(it.qty);
  if (!name || qty === null) return null;
  return { item: name, qty };
}

function parsePaymentData(d, todayKey) {
  const contract = typeof d.contract === 'string' && d.contract.trim() ? d.contract.trim().toUpperCase() : null;
  const supplier = d.supplier ? cleanText(d.supplier, 80) : null;
  const amount = parseAmount(String(d.amount ?? ''));
  const note = d.note ? cleanText(d.note, 200) : '';
  const day = checkDay(d.date, todayKey);
  const payeeName = d.payee_name ? cleanText(d.payee_name, 80) : null;
  const payeePhone = d.payee_phone ? cleanText(d.payee_phone, 30) : null;
  if ((!supplier && !contract) || amount === null || note === null || day === null) return null;
  return { kind: 'payment', contract, supplier, amount, note, date: day, confirm: d.confirm === true,
    payee_name: payeeName, payee_phone: payeePhone };
}

// todayKey: "YYYY-MM-DD" in the business time zone (used for default and limit of entry dates).
// The Mini App sends the project key (pj) with every form. A form without it is read as before.
function parseWebAppData(raw, todayKey = '1970-01-01') {
  let d;
  try { d = JSON.parse(raw); } catch { return null; }
  if (!d || typeof d !== 'object') return null;
  if (d.pj !== undefined && !projectByKey(d.pj)) return null;
  const f = parseFormData(d, todayKey);
  if (f && d.pj !== undefined) f.project = d.pj;
  return f;
}

function parseFormData(d, todayKey) {
  const kind = d.kind;
  if (kind === 'actpay') return parseActPayment(d);
  if (kind === 'delivery' && d.new_supplier) return parseNewSupplier(d);
  if (kind === 'delivery' && Array.isArray(d.items)) return parseReceiptLot(d, todayKey);
  if (kind === 'delivery') return parseDeliveryData(d, todayKey);
  if (kind === 'act' && Array.isArray(d.lines)) return parseActLines(d);
  if (kind === 'payment') return parsePaymentData(d, todayKey);
  if (kind === 'salary') return parseSalaryData(d);
  if (kind === 'contract') return parseContractData(d);
  if (kind === 'report') {
    const rc = typeof d.code === 'string' ? d.code.trim().toUpperCase() : '';
    const workers = Number(d.workers);
    const rt = typeof d.text === 'string' ? d.text.replace(/\s+/g, ' ').trim() : '';
    if (!(rc === 'ALL' || isValidCode(rc))) return null;
    if (!Number.isSafeInteger(workers) || workers < 0 || workers > 999) return null;
    if (!rt || rt.length > 1000) return null;
    return { kind, code: rc, workers, text: rt };
  }
  const code = typeof d.code === 'string' ? d.code.trim().toUpperCase() : '';
  const amount = parseAmount(String(d.amount ?? ''));
  let text = typeof d.text === 'string' ? d.text.replace(/\s+/g, ' ').trim() : '';
  if (d.cat !== undefined && (kind !== 'expense' || !EXPENSE_CATS[d.cat])) return null;
  if (d.cat) text = `${EXPENSE_CATS[d.cat]}: ${text}`;
  if (!['act', 'expense'].includes(kind) || !isValidCode(code) || amount === null || !text) return null;
  if (text.length > 300) return null;
  return { kind, code, amount, text };
}

// Every document and approval carries a date and time (DD.MM.YYYY HH:MM, local time).
const DOC_TZ = () => process.env.TIME_ZONE || 'Asia/Tashkent';
function stampIso(iso, tz = DOC_TZ()) {
  const d = iso ? new Date(iso) : new Date();
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g('day')}.${g('month')}.${g('year')} ${g('hour')}:${g('minute')}`;
}
const stampAt = (deps) => stampIso(new Date().toISOString(), deps.cfg.timeZone);

function checkBudget(total, spent, amount) {
  const remaining = total - spent;
  return { ok: amount <= remaining, remaining };
}

// Payment status of a contract: paid in full, partly paid, or not paid yet.
function contractPayStatus(c) {
  if (c.type === 'supply') {
    if (c.received > 0 && c.paid >= c.received) return 'Оплачен полностью';
    return c.paid > 0 ? 'Частично оплачен' : 'Не оплачен';
  }
  if (c.paid >= c.total) return 'Оплачен полностью';
  return c.paid > 0 ? 'Частично оплачен' : 'Не оплачен';
}

// Owed to the contractor: supply = received minus paid; service = approved acts minus act payments.
function contractOwed(c) {
  return c.type === 'supply' ? c.received - c.paid : c.approvedActs - c.actPaid;
}

// Late only after the agreed due date plus the 15-day grace period (terms are agreed verbally).
function isLate(c, todayKey) {
  return Boolean(c.due_date) && contractOwed(c) > 0 && dayDiff(c.due_date, todayKey) > 15;
}

// One contract line for the contract list: code, name, status, paid, remaining.
function contractListLine(c, currency) {
  return `${c.code} ${c.name}\n  ${contractPayStatus(c)}\n  оплачено ${money(c.paid, currency)} из ${money(c.total, currency)} · остаток ${money(c.total - c.paid, currency)}`;
}

function money(n, currency) {
  return `${Number(n).toLocaleString('en-US')} ${currency}`;
}

// Simple text bar for the dashboard, e.g. [########--] 80%
function progressBar(paid, total, width = 10) {
  if (!total) return `[${'-'.repeat(width)}] 0%`;
  const pct = Math.min(100, Math.round((paid / total) * 100));
  const filled = Math.round((pct / 100) * width);
  return `[${'#'.repeat(filled)}${'-'.repeat(width - filled)}] ${pct}%`;
}
// ---- src/db.js ----

const SCHEMA = `
CREATE TABLE IF NOT EXISTS contracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  contractor TEXT NOT NULL,
  total INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS acts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id),
  description TEXT NOT NULL,
  amount INTEGER NOT NULL,
  photo_file_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  submitted_by INTEGER NOT NULL,
  decided_by INTEGER,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id),
  act_id INTEGER REFERENCES acts(id),
  kind TEXT NOT NULL,
  amount INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  ms_status TEXT NOT NULL DEFAULT 'pending',
  ms_id TEXT,
  ms_error TEXT,
  ms_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_code TEXT NOT NULL,
  workers INTEGER NOT NULL,
  text TEXT NOT NULL,
  submitted_by INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT NOT NULL
);
-- One material list. analog_of_id points to the main item a substitute counts as.
CREATE TABLE IF NOT EXISTS materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  analog_of_id INTEGER REFERENCES materials(id),
  created_at TEXT NOT NULL
);
-- Goods received. Delivery note number is required and unique per supplier.
CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  material_id INTEGER NOT NULL REFERENCES materials(id),
  qty REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL,
  note_no TEXT NOT NULL,
  delivered_on TEXT NOT NULL,
  duplicate_ok INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS deliveries_note ON deliveries(supplier_id, note_no);
-- Money paid to suppliers. Receipt number is derived from id (R-0001), signed by the supplier.
CREATE TABLE IF NOT EXISTS supplier_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  amount INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  paid_on TEXT NOT NULL,
  duplicate_ok INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
-- Daily close by the accountant. Entries are refused for a closed day.
CREATE TABLE IF NOT EXISTS day_closes (
  day TEXT PRIMARY KEY,
  closed_by INTEGER NOT NULL,
  closed_at TEXT NOT NULL
);
-- Extra lines added when a supply delivery goes over the contract amount. Each line points to the line it extends.
CREATE TABLE IF NOT EXISTS contract_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id),
  name TEXT NOT NULL,
  amount INTEGER NOT NULL,
  ref_line_id INTEGER,
  created_day TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- Item names saved once and offered again in dropdowns.
CREATE TABLE IF NOT EXISTS catalog_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
-- Items of a contract with agreed unit price. Amount = qty x unit price.
CREATE TABLE IF NOT EXISTS contract_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id),
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  qty REAL NOT NULL,
  unit_price INTEGER NOT NULL,
  amount INTEGER NOT NULL
);
-- Work lines of an act: item, quantity, unit price from the contract.
CREATE TABLE IF NOT EXISTS act_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  act_id INTEGER NOT NULL REFERENCES acts(id),
  contract_item_id INTEGER,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  qty REAL NOT NULL,
  unit_price INTEGER NOT NULL,
  amount INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS salaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  staff TEXT NOT NULL,
  amount INTEGER NOT NULL,
  created_by INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor INTEGER,
  action TEXT NOT NULL,
  detail TEXT
);
`;

function openStore(file) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  // Contracts added before approval existed are active; new non-admin ones start as 'pending'.
  const contractCols = db.prepare('PRAGMA table_info(contracts)').all().map((c) => c.name);
  if (!contractCols.includes('no_contract')) db.exec('ALTER TABLE contracts ADD COLUMN no_contract INTEGER NOT NULL DEFAULT 0');
  if (!contractCols.includes('id_no')) db.exec('ALTER TABLE contracts ADD COLUMN id_no TEXT');
  if (!contractCols.includes('inn')) db.exec('ALTER TABLE contracts ADD COLUMN inn TEXT');
  if (!contractCols.includes('status')) db.exec("ALTER TABLE contracts ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  if (!contractCols.includes('created_by')) db.exec('ALTER TABLE contracts ADD COLUMN created_by INTEGER');
  if (!contractCols.includes('note')) db.exec("ALTER TABLE contracts ADD COLUMN note TEXT NOT NULL DEFAULT ''");
  const delCols = db.prepare('PRAGMA table_info(deliveries)').all().map((c) => c.name);
  if (!delCols.includes('note')) db.exec("ALTER TABLE deliveries ADD COLUMN note TEXT NOT NULL DEFAULT ''");
  if (!delCols.includes('contract_id')) db.exec('ALTER TABLE deliveries ADD COLUMN contract_id INTEGER');
  if (!delCols.includes('line_id')) db.exec('ALTER TABLE deliveries ADD COLUMN line_id INTEGER');
  if (!contractCols.includes('type')) db.exec("ALTER TABLE contracts ADD COLUMN type TEXT NOT NULL DEFAULT 'service'");
  if (!contractCols.includes('supplier_id')) db.exec('ALTER TABLE contracts ADD COLUMN supplier_id INTEGER');
  if (!contractCols.includes('due_date')) db.exec('ALTER TABLE contracts ADD COLUMN due_date TEXT');
  if (!contractCols.includes('project')) db.exec(`ALTER TABLE contracts ADD COLUMN project TEXT NOT NULL DEFAULT '${DEFAULT_PROJECT}'`);
  const spCols = db.prepare('PRAGMA table_info(supplier_payments)').all().map((c) => c.name);
  if (!spCols.includes('contract_id')) db.exec('ALTER TABLE supplier_payments ADD COLUMN contract_id INTEGER');
  if (!spCols.includes('payee_name')) db.exec('ALTER TABLE supplier_payments ADD COLUMN payee_name TEXT');
  if (!spCols.includes('payee_phone')) db.exec('ALTER TABLE supplier_payments ADD COLUMN payee_phone TEXT');
  if (!contractCols.includes('phone')) db.exec('ALTER TABLE contracts ADD COLUMN phone TEXT');
  if (!contractCols.includes('doc_date')) db.exec('ALTER TABLE contracts ADD COLUMN doc_date TEXT');
  if (!delCols.includes('contract_item_id')) db.exec('ALTER TABLE deliveries ADD COLUMN contract_item_id INTEGER');
  const payCols = db.prepare('PRAGMA table_info(payments)').all().map((c) => c.name);
  if (!payCols.includes('payee_name')) db.exec('ALTER TABLE payments ADD COLUMN payee_name TEXT');
  if (!payCols.includes('payee_phone')) db.exec('ALTER TABLE payments ADD COLUMN payee_phone TEXT');

  // Older databases had UNIQUE(supplier_id, note_no) on deliveries. Rebuild the table once so a note can hold several items.
  const delSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='deliveries'").get()?.sql ?? '';
  if (/UNIQUE\s*\(\s*supplier_id\s*,\s*note_no\s*\)/i.test(delSql)) {
    db.exec(`CREATE TABLE deliveries_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      material_id INTEGER NOT NULL REFERENCES materials(id),
      qty REAL NOT NULL, unit TEXT NOT NULL DEFAULT '', amount INTEGER NOT NULL,
      note_no TEXT NOT NULL, delivered_on TEXT NOT NULL, duplicate_ok INTEGER NOT NULL DEFAULT 0,
      created_by INTEGER NOT NULL, created_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      contract_id INTEGER, line_id INTEGER, contract_item_id INTEGER);
      INSERT INTO deliveries_new (id,supplier_id,material_id,qty,unit,amount,note_no,delivered_on,duplicate_ok,created_by,created_at,note,contract_id,line_id,contract_item_id)
        SELECT id,supplier_id,material_id,qty,unit,amount,note_no,delivered_on,duplicate_ok,created_by,created_at,note,contract_id,line_id,contract_item_id FROM deliveries;
      DROP TABLE deliveries;
      ALTER TABLE deliveries_new RENAME TO deliveries;
      CREATE INDEX IF NOT EXISTS deliveries_note ON deliveries(supplier_id, note_no);`);
  }
  const actCols = db.prepare('PRAGMA table_info(acts)').all().map((c) => c.name);
  if (!actCols.includes('paid_by')) db.exec('ALTER TABLE acts ADD COLUMN paid_by INTEGER');
  if (!actCols.includes('paid_at')) db.exec('ALTER TABLE acts ADD COLUMN paid_at TEXT');
  if (!actCols.includes('confirmed_by')) db.exec('ALTER TABLE acts ADD COLUMN confirmed_by INTEGER');
  if (!actCols.includes('confirmed_at')) db.exec('ALTER TABLE acts ADD COLUMN confirmed_at TEXT');

  const now = () => new Date().toISOString();
  const q = (sql) => db.prepare(sql);

  return {
    createContract({ code, name, contractor, total, status = 'active', created_by = null, note = '', type = 'service',
      supplier_id = null, due_date = null, phone = null, doc_date = null, no_contract = 0, id_no = null, inn = null,
      project = DEFAULT_PROJECT }) {
      const r = q(`INSERT INTO contracts (code,name,contractor,total,status,created_by,note,created_at,type,supplier_id,due_date,phone,doc_date,no_contract,id_no,inn,project)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(code, name, contractor, total, status, created_by, note, now(), type, supplier_id, due_date, phone, doc_date, no_contract, id_no, inn, project);
      return Number(r.lastInsertRowid);
    },
    countContracts(type) {
      return q('SELECT COUNT(*) AS n FROM contracts WHERE type=?').get(type).n;
    },
    insertContractItems(contractId, items) {
      const ins = q('INSERT INTO contract_items (contract_id,name,unit,qty,unit_price,amount) VALUES (?,?,?,?,?,?)');
      for (const it of items) ins.run(contractId, it.name, it.unit, it.qty, it.unit_price, it.amount);
    },
    contractItems(contractId) {
      return q('SELECT * FROM contract_items WHERE contract_id=? ORDER BY id').all(contractId);
    },
    deliveredQtyOfItem(contractItemId) {
      return q('SELECT COALESCE(SUM(qty),0) AS s FROM deliveries WHERE contract_item_id=?').get(contractItemId).s;
    },
    insertActLines(actId, lines) {
      const ins = q('INSERT INTO act_lines (act_id,contract_item_id,name,unit,qty,unit_price,amount) VALUES (?,?,?,?,?,?,?)');
      for (const l of lines) ins.run(actId, l.contract_item_id, l.name, l.unit, l.qty, l.unit_price, l.amount);
    },
    actLines(actId) {
      return q('SELECT * FROM act_lines WHERE act_id=? ORDER BY id').all(actId);
    },
    rememberItem(name, kind, unit) {
      q('INSERT OR IGNORE INTO catalog_items (name,kind,unit,created_at) VALUES (?,?,?,?)').run(name, kind, unit, now());
    },
    listCatalogNames() {
      return q('SELECT name FROM catalog_items ORDER BY name').all().map((r) => r.name);
    },
    setContractStatus(id, status) {
      return q('UPDATE contracts SET status=? WHERE id=? AND status=?').run(status, id, 'pending').changes;
    },
    setTotal(code, total) {
      return q('UPDATE contracts SET total=? WHERE code=?').run(total, code).changes;
    },
    getContract(code) {
      return q('SELECT * FROM contracts WHERE code=?').get(code) ?? null;
    },
    getContractById(id) {
      return q('SELECT * FROM contracts WHERE id=?').get(id) ?? null;
    },
    counterpartyPhones() {
      return q(`SELECT contractor, phone FROM contracts WHERE phone IS NOT NULL AND phone <> '' ORDER BY id`).all();
    },
    countNoContracts() {
      return q('SELECT COUNT(*) AS n FROM contracts WHERE no_contract=1').get().n;
    },
    findNoContract(name) {
      return q('SELECT * FROM contracts WHERE no_contract=1 AND contractor=? COLLATE NOCASE').get(name) ?? null;
    },
    listContracts() {
      return q(`SELECT c.*,
                  COALESCE((SELECT SUM(amount) FROM payments p WHERE p.contract_id=c.id),0)
                  + COALESCE((SELECT SUM(amount) FROM supplier_payments sp WHERE sp.contract_id=c.id),0) AS paid,
                  COALESCE((SELECT SUM(amount) FROM payments p WHERE p.contract_id=c.id AND p.kind='act'),0) AS actPaid,
                  COALESCE((SELECT SUM(amount) FROM deliveries d WHERE d.contract_id=c.id),0) AS received,
                  COALESCE((SELECT SUM(amount) FROM acts a WHERE a.contract_id=c.id AND a.status='approved'),0) AS approvedActs,
                  (SELECT name FROM suppliers s WHERE s.id=c.supplier_id) AS supplier
                FROM contracts c ORDER BY c.code`).all();
    },
    contractReceived(contractId) {
      return q('SELECT COALESCE(SUM(amount),0) AS s FROM deliveries WHERE contract_id=?').get(contractId).s;
    },
    contractPaidToSupplier(contractId) {
      return q('SELECT COALESCE(SUM(amount),0) AS s FROM supplier_payments WHERE contract_id=?').get(contractId).s;
    },
    findSupplierById(id) {
      return q('SELECT * FROM suppliers WHERE id=?').get(id) ?? null;
    },
    addContractTotal(id, delta) {
      return q('UPDATE contracts SET total=total+? WHERE id=?').run(delta, id).changes;
    },
    insertContractLine({ contract_id, name, amount, ref_line_id = null, created_day }) {
      return Number(q(`INSERT INTO contract_lines (contract_id,name,amount,ref_line_id,created_day,created_at)
                       VALUES (?,?,?,?,?,?)`).run(contract_id, name, amount, ref_line_id, created_day, now()).lastInsertRowid);
    },
    lastLineNamed(contractId, name) {
      return q('SELECT * FROM contract_lines WHERE contract_id=? AND name=? ORDER BY id DESC LIMIT 1').get(contractId, name) ?? null;
    },
    linesOn(day) {
      return q(`SELECT l.*, c.code FROM contract_lines l JOIN contracts c ON c.id=l.contract_id
                WHERE l.created_day=? ORDER BY l.id`).all(day);
    },
    actsBetween(sinceIso, untilIso) {
      return q(`SELECT a.*, c.code FROM acts a JOIN contracts c ON c.id=a.contract_id
                WHERE a.created_at>=? AND a.created_at<? ORDER BY a.id`).all(sinceIso, untilIso);
    },
    servicePaymentsBetween(sinceIso, untilIso) {
      return q(`SELECT p.*, c.code FROM payments p JOIN contracts c ON c.id=p.contract_id
                WHERE p.created_at>=? AND p.created_at<? ORDER BY p.id`).all(sinceIso, untilIso);
    },
    spent(contractId) {
      return q('SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE contract_id=?').get(contractId).s;
    },
    recentPayments(contractId, limit = 5) {
      return q('SELECT * FROM payments WHERE contract_id=? ORDER BY id DESC LIMIT ?').all(contractId, limit);
    },

    createAct({ contract_id, description, amount, photo_file_id, submitted_by }) {
      const r = q(`INSERT INTO acts (contract_id,description,amount,photo_file_id,submitted_by,created_at)
                   VALUES (?,?,?,?,?,?)`)
        .run(contract_id, description, amount, photo_file_id ?? null, submitted_by, now());
      return Number(r.lastInsertRowid);
    },
    getAct(id) {
      return q('SELECT * FROM acts WHERE id=?').get(id) ?? null;
    },
    decideAct(id, status, actor) {
      return q(`UPDATE acts SET status=?, decided_by=?, decided_at=? WHERE id=? AND status='pending'`)
        .run(status, actor, now(), id).changes;
    },
    pendingActs() {
      return q(`SELECT a.*, c.code FROM acts a JOIN contracts c ON c.id=a.contract_id
                WHERE a.status='pending' ORDER BY a.id`).all();
    },
    // Step 1 of the payment chain: the foreman confirms the work is done.
    confirmAct(id, by) {
      return q(`UPDATE acts SET confirmed_by=?, confirmed_at=? WHERE id=? AND status='pending' AND confirmed_at IS NULL`)
        .run(by, now(), id).changes;
    },
    // Step 3: the accountant pays. Only an approved, confirmed act that is not paid yet.
    markActPaid(id, by) {
      return q(`UPDATE acts SET paid_by=?, paid_at=? WHERE id=? AND status='approved'
                AND confirmed_at IS NOT NULL AND decided_by IS NOT NULL AND paid_at IS NULL`)
        .run(by, now(), id).changes;
    },
    approvedUnpaidActs() {
      return q(`SELECT a.*, c.code FROM acts a JOIN contracts c ON c.id=a.contract_id
                WHERE a.status='approved' AND a.paid_at IS NULL ORDER BY a.id`).all();
    },

    createPayment({ contract_id, act_id = null, kind, amount, note, created_by, payee_name = null, payee_phone = null }) {
      const r = q(`INSERT INTO payments (contract_id,act_id,kind,amount,note,created_by,created_at,payee_name,payee_phone)
                   VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(contract_id, act_id, kind, amount, note, created_by, now(), payee_name, payee_phone);
      return Number(r.lastInsertRowid);
    },
    getPayment(id) {
      return q(`SELECT p.*, c.code, c.contractor FROM payments p JOIN contracts c ON c.id=p.contract_id
                WHERE p.id=?`).get(id) ?? null;
    },
    setPaymentSync(id, { ms_status, ms_id = null, ms_error = null }) {
      return q(`UPDATE payments SET ms_status=?, ms_id=COALESCE(?,ms_id), ms_error=?, ms_attempts=ms_attempts+1
                WHERE id=?`).run(ms_status, ms_id, ms_error, id).changes;
    },
    unsynced() {
      return q(`SELECT p.id FROM payments p
                WHERE p.ms_status IN ('pending','failed') AND p.ms_attempts < 10 ORDER BY p.id`).all();
    },
    failedSyncCount() {
      return q(`SELECT COUNT(*) AS n FROM payments WHERE ms_status='failed'`).get().n;
    },

    // Dashboard: everything that happened today (UTC date) and open items.
    // sinceIso = UTC instant of local midnight, so "today" follows the business time zone.
    dashboard(sinceIso) {
      const countActs = (status) => q(`SELECT COUNT(*) AS n FROM acts WHERE status=? AND created_at>=?`)
        .get(status, sinceIso).n;
      const sumPaid = q(`SELECT COALESCE(SUM(amount),0) AS s, COUNT(*) AS n FROM payments
                         WHERE created_at>=?`).get(sinceIso);
      return {
        actsSubmittedToday: q(`SELECT COUNT(*) AS n FROM acts WHERE created_at>=?`).get(sinceIso).n,
        actsApprovedToday: countActs('approved'),
        actsRejectedToday: countActs('rejected'),
        pendingActs: q(`SELECT COUNT(*) AS n FROM acts WHERE status='pending'`).get().n,
        paidToday: sumPaid.s,
        paymentsToday: sumPaid.n,
        failedSync: q(`SELECT COUNT(*) AS n FROM payments WHERE ms_status='failed'`).get().n,
      };
    },

    listSalaries() {
      return q('SELECT * FROM salaries ORDER BY id').all();
    },
    createSalary({ project, staff, amount, created_by }) {
      return Number(q('INSERT INTO salaries (project,staff,amount,created_by,created_at) VALUES (?,?,?,?,?)')
        .run(project, staff, amount, created_by, now()).lastInsertRowid);
    },

    createReport({ contract_code, workers, text, submitted_by }) {
      const r = q('INSERT INTO reports (contract_code,workers,text,submitted_by,created_at) VALUES (?,?,?,?,?)')
        .run(contract_code, workers, text, submitted_by, now());
      return Number(r.lastInsertRowid);
    },
    reportsSince(sinceIso) {
      return q('SELECT * FROM reports WHERE created_at>=? ORDER BY id').all(sinceIso);
    },

    // Suppliers and materials
    findSupplier(name) {
      return q('SELECT * FROM suppliers WHERE name=?').get(name) ?? null;
    },
    insertSupplier(name) {
      return Number(q('INSERT INTO suppliers (name,created_at) VALUES (?,?)').run(name, now()).lastInsertRowid);
    },
    listSupplierNames() {
      return q('SELECT name FROM suppliers ORDER BY name').all().map((r) => r.name);
    },
    findMaterial(name) {
      return q('SELECT * FROM materials WHERE name=?').get(name) ?? null;
    },
    insertMaterial(name, analogOfId = null) {
      return Number(q('INSERT INTO materials (name,analog_of_id,created_at) VALUES (?,?,?)')
        .run(name, analogOfId, now()).lastInsertRowid);
    },
    setMaterialAnalog(id, analogOfId) {
      return q('UPDATE materials SET analog_of_id=? WHERE id=?').run(analogOfId, id).changes;
    },
    aliasCount(id) {
      return q('SELECT COUNT(*) AS n FROM materials WHERE analog_of_id=?').get(id).n;
    },
    listMaterialNames() {
      return q('SELECT name FROM materials ORDER BY name').all().map((r) => r.name);
    },

    // Deliveries
    findDeliveryNote(supplierId, noteNo) {
      return q('SELECT * FROM deliveries WHERE supplier_id=? AND note_no=?').get(supplierId, noteNo) ?? null;
    },
    findSameDelivery(supplierId, day, amount) {
      return q('SELECT * FROM deliveries WHERE supplier_id=? AND delivered_on=? AND amount=?').all(supplierId, day, amount);
    },
    insertDelivery(row) {
      return Number(q(`INSERT INTO deliveries (supplier_id,material_id,qty,unit,amount,note_no,delivered_on,duplicate_ok,created_by,created_at,note,contract_id,line_id,contract_item_id)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(row.supplier_id, row.material_id, row.qty, row.unit, row.amount, row.note_no, row.delivered_on,
          row.duplicate_ok, row.created_by, now(), row.note ?? '', row.contract_id ?? null, row.line_id ?? null,
          row.contract_item_id ?? null).lastInsertRowid);
    },
    deliveriesOn(day) {
      return q(`SELECT d.*, s.name AS supplier, m.name AS material, c.code AS contract_code FROM deliveries d
                JOIN suppliers s ON s.id=d.supplier_id JOIN materials m ON m.id=d.material_id
                LEFT JOIN contracts c ON c.id=d.contract_id
                WHERE d.delivered_on=? ORDER BY d.id`).all(day);
    },

    // Supplier payments
    findSamePayment(supplierId, day, amount) {
      return q('SELECT * FROM supplier_payments WHERE supplier_id=? AND paid_on=? AND amount=?').all(supplierId, day, amount);
    },
    insertSupplierPayment(row) {
      return Number(q(`INSERT INTO supplier_payments (supplier_id,amount,note,paid_on,duplicate_ok,created_by,created_at,contract_id,payee_name,payee_phone)
                       VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(row.supplier_id, row.amount, row.note, row.paid_on, row.duplicate_ok, row.created_by, now(),
          row.contract_id ?? null, row.payee_name ?? null, row.payee_phone ?? null).lastInsertRowid);
    },
    paymentsOn(day) {
      return q(`SELECT p.*, s.name AS supplier, c.code AS contract_code FROM supplier_payments p
                JOIN suppliers s ON s.id=p.supplier_id LEFT JOIN contracts c ON c.id=p.contract_id
                WHERE p.paid_on=? ORDER BY p.id`).all(day);
    },

    // Balances: owed = received - paid, per supplier. Materials are grouped under their main item.
    supplierBalances() {
      return q(`SELECT s.id, s.name,
                  (SELECT COALESCE(SUM(amount),0) FROM deliveries d WHERE d.supplier_id=s.id) AS received,
                  (SELECT COALESCE(SUM(amount),0) FROM supplier_payments p WHERE p.supplier_id=s.id) AS paid
                FROM suppliers s ORDER BY s.name`).all();
    },
    materialTotals() {
      return q(`SELECT r.id, r.name, MAX(d.unit) AS unit, SUM(d.qty) AS qty, SUM(d.amount) AS amount, COUNT(d.id) AS n
                FROM deliveries d
                JOIN materials m ON m.id=d.material_id
                JOIN materials r ON r.id=COALESCE(m.analog_of_id, m.id)
                GROUP BY r.id ORDER BY r.name`).all();
    },
    dayClose(day) {
      return q('SELECT * FROM day_closes WHERE day=?').get(day) ?? null;
    },
    closeDay(day, by) {
      q('INSERT INTO day_closes (day,closed_by,closed_at) VALUES (?,?,?)').run(day, by, now());
    },

    audit(actor, action, detail = '') {
      q('INSERT INTO audit (at,actor,action,detail) VALUES (?,?,?,?)').run(now(), actor ?? null, action, detail);
    },
    close() {
      db.close();
    },
  };
}
// ---- src/telegram.js ----
// Minimal Telegram Bot API client (no dependencies).
function createTelegram(token, fetchImpl = fetch) {
  const base = `https://api.telegram.org/bot${token}`;

  async function call(method, body = {}) {
    const res = await fetchImpl(`${base}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description}`);
    return data.result;
  }

  return {
    call,
    getUpdates: (offset, timeout = 30) =>
      call('getUpdates', { offset, timeout, allowed_updates: ['message', 'callback_query'] }),
    sendMessage: (chat_id, text, extra = {}) => call('sendMessage', { chat_id, text, ...extra }),
    sendPhoto: (chat_id, photo, caption, extra = {}) =>
      call('sendPhoto', { chat_id, photo, caption, ...extra }),
    answerCallbackQuery: (callback_query_id, text = '', show_alert = false) =>
      call('answerCallbackQuery', { callback_query_id, text, show_alert }),
  };
}
// ---- src/moysklad.js ----
// MoySklad JSON API client (remap 1.2). Money is sent in minor units (x100).
// Endpoint and field names follow the public API; verify against a test account before go-live.
function createMoySklad(cfg, fetchImpl = fetch) {
  const configured = Boolean(cfg.token);
  const cache = new Map();

  async function call(method, pathAndQuery, body) {
    const res = await fetchImpl(cfg.baseUrl + pathAndQuery, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json;charset=utf-8',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
    if (!res.ok) {
      const msg = data?.errors?.[0]?.error ?? text.slice(0, 200);
      throw new Error(`MoySklad ${res.status}: ${msg}`);
    }
    return data;
  }

  async function findByName(entity, name) {
    const key = `${entity}:${name}`;
    if (cache.has(key)) return cache.get(key);
    const data = await call('GET', `/entity/${entity}?filter=${encodeURIComponent(`name=${name}`)}&limit=1`);
    const row = data?.rows?.[0] ?? null;
    if (row) cache.set(key, row);
    return row;
  }

  async function counterparty(name) {
    const found = await findByName('counterparty', name);
    if (found) return found;
    const created = await call('POST', '/entity/counterparty', { name });
    cache.set(`counterparty:${name}`, created);
    return created;
  }

  async function organization() {
    if (cfg.organizationName) {
      const org = await findByName('organization', cfg.organizationName);
      if (!org) throw new Error(`MoySklad organization not found: ${cfg.organizationName}`);
      return org;
    }
    const data = await call('GET', '/entity/organization?limit=1');
    if (!data?.rows?.[0]) throw new Error('No organization in MoySklad');
    return data.rows[0];
  }

  // Format MoySklad expects: "YYYY-MM-DD HH:MM:SS" in the account's time zone.
  function momentNow() {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: cfg.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(new Date());
  }

  return {
    configured,

    // Creates a payment document in MoySklad and returns its id.
    async createPayment({ amount, contractor, description }) {
      const org = await organization();
      const cp = await counterparty(contractor);
      const body = {
        organization: { meta: org.meta },
        agent: { meta: cp.meta },
        sum: amount * 100,
        description,
        moment: momentNow(),
        applicable: cfg.applicable,
      };
      if (cfg.expenseItemName) {
        const item = await findByName('expenseitem', cfg.expenseItemName);
        if (!item) throw new Error(`MoySklad expense item not found: ${cfg.expenseItemName}`);
        body.expenseItem = { meta: item.meta };
      }
      const doc = await call('POST', `/entity/${cfg.docType}`, body);
      return doc.id;
    },
  };
}
// ---- src/bot.js ----

const HELP = (currency) => `Нажмите кнопку ниже. Текстовые команды тоже работают:
/contract add КОД | Название | Подрядчик | Сумма  (админ)
/budget КОД Сумма  (админ, задаёт бюджет договора)
/contracts  все договоры: оплачено и остаток
/status КОД  один договор и последние платежи
/act КОД Сумма Описание  (прораб)
/expense КОД Сумма Описание  (админ, бухгалтер)
/dashboard  сводка за сегодня
/report  итоги по компании
/sync  повторить отправку платежей в МойСклад (админ)
Суммы в целых ${currency}.`;

function adminIds(cfg) {
  return [...cfg.roles].filter(([, role]) => role === 'admin').map(([id]) => id);
}

// Pushes one payment to MoySklad. Never throws: failures are stored for retry.
async function syncPayment(deps, paymentId) {
  const p = deps.db.getPayment(paymentId);
  if (!p) return 'missing';
  if (!deps.ms.configured) return 'pending'; // queued until MS_TOKEN is set
  try {
    const msId = await deps.ms.createPayment({
      amount: p.amount,
      contractor: p.contractor,
      description: `[${p.code}] ${p.note} (payment #${p.id})`,
    });
    deps.db.setPaymentSync(paymentId, { ms_status: 'synced', ms_id: String(msId) });
    return 'synced';
  } catch (e) {
    deps.db.setPaymentSync(paymentId, { ms_status: 'failed', ms_error: String(e.message).slice(0, 500) });
    console.error(`MoySklad sync failed for payment ${paymentId}:`, e.message);
    return 'failed';
  }
}

async function syncPending(deps) {
  if (!deps.ms.configured) return 0;
  let synced = 0;
  for (const { id } of deps.db.unsynced()) {
    if ((await syncPayment(deps, id)) === 'synced') synced++;
  }
  return synced;
}

// UTC offset of a time zone at a given instant, in milliseconds.
function tzOffsetMs(date, tz) {
  const v = {};
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date)) v[p.type] = p.value;
  const asUtc = Date.UTC(+v.year, +v.month - 1, +v.day, +v.hour, +v.minute, +v.second);
  return asUtc - (date.getTime() - date.getMilliseconds());
}

// UTC instant of local midnight for the local date of `date` in `tz`.
function startOfLocalDay(date, tz) {
  const [y, m, d] = new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(date).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - tzOffsetMs(date, tz));
}

function dayCloseLine(deps, dayKey) {
  return deps.db.dayClose(dayKey)
    ? `День ${dayKey}: закрыт бухгалтером`
    : `❗ День ${dayKey}: НЕ ЗАКРЫТ (нужна сверка бухгалтера)`;
}

function supplierLines(deps) {
  const rows = deps.db.supplierBalances();
  if (!rows.length) return [];
  const cur = deps.cfg.currency;
  return ['Поставщики (долг):',
    ...rows.map((s) => `  ${s.name}: получено ${money(s.received, cur)}, оплачено ${money(s.paid, cur)}, долг ${money(s.received - s.paid, cur)}`),
    ''];
}

function buildDashboard(deps, now = new Date()) {
  const { cfg, db } = deps;
  const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: cfg.timeZone }).format(now);
  const d = db.dashboard(startOfLocalDay(now, cfg.timeZone).toISOString());
  const contracts = db.listContracts();
  const lines = [
    `Сводка ${localDate} (${cfg.timeZone})`,
    '',
    `Акты за сегодня: отправлено ${d.actsSubmittedToday}, утверждено ${d.actsApprovedToday}, отклонено ${d.actsRejectedToday}`,
    `Ждут утверждения: ${d.pendingActs}`,
    `Оплачено сегодня: ${money(d.paidToday, cfg.currency)} (платежей: ${d.paymentsToday})`,
    `Ошибки МойСклад: ${d.failedSync}`,
    dayCloseLine(deps, localDate),
    '',
    ...supplierLines(deps),
    'Договоры:',
  ];
  if (!contracts.length) lines.push('  пока нет');
  for (const c of contracts) {
    const balance = c.total - c.paid;
    lines.push(`${c.code} ${c.name}`);
    lines.push(`  ${progressBar(c.paid, c.total)} оплачено ${money(c.paid, cfg.currency)} из ${money(c.total, cfg.currency)}`);
    lines.push(`  остаток ${money(balance, cfg.currency)}`);
  }
  return lines.join('\n');
}

// Posts the dashboard to all admins once per local day at DASHBOARD_HOUR.
async function postDailyDashboard(deps, nowDate = new Date()) {
  const { cfg } = deps;
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: cfg.timeZone, hour: '2-digit', hour12: false }).format(nowDate));
  const dayKey = new Intl.DateTimeFormat('sv-SE', { timeZone: cfg.timeZone }).format(nowDate);
  if (hour !== cfg.dashboardHour || deps.lastDashboardDay === dayKey) return false;
  deps.lastDashboardDay = dayKey;
  const reports = deps.db.reportsSince(startOfLocalDay(nowDate, cfg.timeZone).toISOString());
  const repLines = reports.length
    ? ['', 'Отчёты за день:', ...reports.map((r) => `#${r.id} ${r.contract_code}, людей ${r.workers}: ${r.text}`)]
    : ['', 'Отчётов за день нет.'];
  const texts = [[buildDashboard(deps, nowDate), ...repLines].join('\n')];
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: cfg.timeZone, weekday: 'short' }).format(nowDate);
  if (weekday === cfg.weeklyDay) texts.push(buildWeekly(deps, nowDate));
  for (const id of adminIds(cfg)) {
    for (const text of texts) {
      await deps.tg.sendMessage(id, text).catch((e) => console.error('dashboard send failed', id, e.message));
    }
  }
  return true;
}

// Step 1: the foreman confirms the work is done. Button goes to every foreman.
async function notifyForemenOfAct(deps, act, contract) {
  const cur = deps.cfg.currency;
  const text = `Акт #${act.id} по ${contract.code} (${contract.name})\nСумма: ${money(act.amount, cur)}\n` +
    `Работа: ${act.description}\nПодтвердите, что работа выполнена.`;
  const extra = { reply_markup: { inline_keyboard: [[{ text: 'Работа выполнена', callback_data: `act:confirm:${act.id}`, style: 'primary' }]] } };
  for (const id of holdersOf(deps.cfg, 'act.confirm')) {
    deps.tg.sendMessage(id, text, extra).catch((e) => console.error('notify foreman failed', id, e.message));
  }
}

async function notifyAdminsOfAct(deps, act, contract) {
  const cur = deps.cfg.currency;
  const who = contract.no_contract ? `без договора (${contract.contractor}), ${contract.code}` : `по ${contract.code} (${contract.name})`;
  const left = contract.no_contract ? '' :
    `\nОстаток после утверждения: ${money(contract.total - deps.db.spent(contract.id) - act.amount, cur)}`;
  const caption = `Акт #${act.id} ${who}\n` +
    `Сумма: ${money(act.amount, cur)}\nРабота: ${act.description}${left}`;
  const extra = {
    reply_markup: {
      inline_keyboard: [[
        { text: 'Утвердить', callback_data: `act:approve:${act.id}`, style: 'success' },
        { text: 'Отклонить', callback_data: `act:reject:${act.id}`, style: 'danger' },
      ]],
    },
  };
  for (const id of adminIds(deps.cfg)) {
    const p = act.photo_file_id
      ? deps.tg.sendPhoto(id, act.photo_file_id, caption, extra)
      : deps.tg.sendMessage(id, caption, extra);
    await p.catch((e) => console.error('notify admin failed', id, e.message));
  }
}

// Foreman's daily report: saved, then sent to all admins at once.
async function saveReport(deps, msg, role, f) {
  const chat = msg.chat.id;
  if (!can(role, 'act.submit')) return deps.tg.sendMessage(chat, 'Нет доступа.');
  let name = 'Весь объект';
  if (f.code !== 'ALL') {
    const c = deps.db.getContract(f.code);
    if (!c) return deps.tg.sendMessage(chat, `Договор ${f.code} не найден.`);
    if (c.status !== 'active') return deps.tg.sendMessage(chat, contractNotActiveText(c));
    name = c.name;
  }
  const id = deps.db.createReport({ contract_code: f.code, workers: f.workers, text: f.text, submitted_by: msg.from.id });
  deps.db.audit(msg.from.id, 'report.submit', `#${id} ${f.code} ${f.workers}`);
  const caption = `Отчёт за день #${id}\nОбъект: ${f.code} (${name})\nЛюдей на объекте: ${f.workers}\nСделано: ${f.text}`;
  for (const aid of adminIds(deps.cfg)) {
    await deps.tg.sendMessage(aid, caption).catch((e) => console.error('report notify failed', aid, e.message));
  }
  return deps.tg.sendMessage(chat, `Отчёт #${id} отправлен администратору.`);
}

// Weekly summary: last 7 local days, from the same numbers as the dashboard.
function buildWeekly(deps, now = new Date()) {
  const { cfg, db } = deps;
  const dayStart = startOfLocalDay(now, cfg.timeZone);
  const since = new Date(dayStart.getTime() - 6 * 86_400_000);
  const d = db.dashboard(since.toISOString());
  const reports = db.reportsSince(since.toISOString());
  const contracts = db.listContracts();
  const endKey = new Intl.DateTimeFormat('sv-SE', { timeZone: cfg.timeZone }).format(now);
  const lines = [
    `Итоги за неделю (по ${endKey})`,
    '',
    `Акты: отправлено ${d.actsSubmittedToday}, утверждено ${d.actsApprovedToday}, отклонено ${d.actsRejectedToday}`,
    `Ждут утверждения: ${d.pendingActs}`,
    `Оплачено за неделю: ${money(d.paidToday, cfg.currency)} (платежей: ${d.paymentsToday})`,
    `Отчётов за день от прораба: ${reports.length}`,
    `Ошибки МойСклад: ${d.failedSync}`,
    '',
    'Договоры:',
  ];
  if (!contracts.length) lines.push('  пока нет');
  for (const c of contracts) {
    lines.push(`${c.code} ${c.name}`);
    lines.push(`  ${progressBar(c.paid, c.total)} оплачено ${money(c.paid, cfg.currency)} из ${money(c.total, cfg.currency)}`);
    lines.push(`  остаток ${money(c.total - c.paid, cfg.currency)}`);
  }
  return lines.join('\n');
}

// Receipt number for a supplier payment: R-0001, R-0002, ... (the supplier signs it).
const receiptNo = (id) => `R-${String(id).padStart(4, '0')}`;
const localDayKey = (date, tz) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(date);

// Delivery from a supplier. Every check runs before anything is written.
// A possible duplicate is refused until the form is sent again with confirm = true.
async function saveDelivery(deps, msg, role, f) {
  const chat = msg.chat.id;
  const reply = (text) => deps.tg.sendMessage(chat, text);
  const { db, cfg } = deps;
  const cur = cfg.currency;
  if (!can(role, 'delivery.add')) return reply('Нет доступа.');
  if (db.dayClose(f.date)) return reply(`День ${f.date} уже закрыт. Запись в закрытый день не принимается. Обратитесь к бухгалтеру.`);

  // A receipt always belongs to a supply contract. The supplier comes from the contract.
  const contract = f.contract ? db.getContract(f.contract) : null;
  if (!contract) return reply('Поставку записывают к договору на поставку материалов. Выберите договор.');
  if (contract.type !== 'supply') {
    return reply(`Договор ${contract.code} — на услуги. Поставку можно записать только к договору на поставку материалов.`);
  }
  if (contract.status !== 'active') return reply(contractNotActiveText(contract));
  f.supplier = db.findSupplierById(contract.supplier_id).name;

  const sup = db.findSupplier(f.supplier);
  if (sup) {
    const dup = db.findDeliveryNote(sup.id, f.note_no);
    if (dup) return reply(`Накладная ${f.note_no} от ${sup.name} уже внесена (поставка #${dup.id}). Повторно записать нельзя.`);
  }

  // Analog: the delivered item is recorded as the main item, so it stays one line in the balance.
  let rootId = null;
  if (f.analog) {
    const main = db.findMaterial(f.analog);
    if (!main) return reply(`Основной материал «${f.analog}» не найден в списке. Введите его точное название или очистите поле аналога.`);
    rootId = main.analog_of_id ?? main.id;
  }
  const mat = db.findMaterial(f.material);
  if (mat && rootId !== null && mat.id !== rootId && db.aliasCount(mat.id) > 0) {
    return reply(`«${mat.name}» уже основной материал для других аналогов, его нельзя сделать аналогом.`);
  }

  const similar = sup ? db.findSameDelivery(sup.id, f.date, f.amount) : [];
  if (similar.length && !f.confirm) {
    const s = similar[0];
    return reply(`Похожая поставка уже есть: #${s.id}, ${money(s.amount, cur)}, ${s.delivered_on}, накладная ${s.note_no}.\n` +
      'Если это другая поставка, откройте форму снова и отметьте «Это отдельная поставка».');
  }

  // Over the contract amount: warn and wait for confirmation, then add an extra line to the contract.
  const remaining = contract.total - db.contractReceived(contract.id);
  const over = f.amount - remaining;
  if (over > 0 && !f.confirm) {
    return reply(`Поставка больше суммы договора ${contract.code}. Остаток: ${money(Math.max(remaining, 0), cur)}, поставка: ${money(f.amount, cur)}.\n` +
      `Если это верно, отправьте форму снова с подтверждением: на ${money(over, cur)} будет добавлена доп. строка, и сумма договора вырастет.`);
  }

  const supplierId = sup ? sup.id : db.insertSupplier(f.supplier);
  let materialId;
  if (mat) {
    materialId = mat.id;
    if (rootId !== null && rootId !== mat.id && mat.analog_of_id !== rootId) db.setMaterialAnalog(mat.id, rootId);
  } else {
    materialId = db.insertMaterial(f.material, rootId);
  }
  let lineId = null;
  let extraText = '';
  if (over > 0) {
    const ref = db.lastLineNamed(contract.id, f.material);
    lineId = db.insertContractLine({ contract_id: contract.id, name: f.material, amount: over, ref_line_id: ref?.id ?? null, created_day: f.date });
    db.addContractTotal(contract.id, over);
    extraText = `\nДоп. строка #${lineId} на ${money(over, cur)}${ref ? ` (к строке #${ref.id})` : ''}. ` +
      `Сумма договора ${contract.code}: ${money(contract.total + over, cur)}.`;
  }
  const id = db.insertDelivery({
    supplier_id: supplierId, material_id: materialId, qty: f.qty, unit: f.unit, amount: f.amount,
    note_no: f.note_no, delivered_on: f.date, duplicate_ok: similar.length || over > 0 ? 1 : 0, created_by: msg.from.id,
    note: f.note, contract_id: contract.id, line_id: lineId,
  });
  db.audit(msg.from.id, 'delivery.add', `#${id} ${contract.code} ${f.supplier} ${f.note_no} ${f.amount}`);
  const bal = db.supplierBalances().find((s) => s.id === supplierId);
  return reply(`Поставка #${id} записана ${stampAt(deps)} по ${contract.code}.\n${f.supplier}, накладная ${f.note_no}\n` +
    `${f.material}: ${f.qty} ${f.unit} на ${money(f.amount, cur)}\n` +
    `Долг поставщику: ${money(bal.received - bal.paid, cur)}${extraText}`);
}

const fmtQty = (n) => String(Math.round(n * 1000) / 1000).replace('.', ',');
const findItem = (items, name) => items.find((c) => c.name.toLowerCase() === name.toLowerCase()) ?? null;

// Payment checks for an act. Returns the refusal text, or null when the act may be paid by this user.
function actPayBlock(deps, act, userId, role) {
  if (!can(role, 'payment.add')) return 'Оплачивать может только бухгалтер или контролёр.';
  if (!act) return 'Акт не найден.';
  if (act.paid_at) return 'Уже оплачено.';
  if (!act.confirmed_at) return 'Нет подтверждения прораба. Оплата запрещена.';
  if (act.status !== 'approved' || !act.decided_by) return 'Нет утверждения администратора. Оплата запрещена.';
  // Approver and payer must be different people.
  if (userId === act.decided_by) return 'Оплату не может провести тот же, кто утвердил акт.';
  return null;
}

// Second step of paying an act: the payee's name and phone, typed after the pay button.
async function completeActPayment(deps, chatId, userId, role, actId, payText) {
  const reply = (t) => deps.tg.sendMessage(chatId, t);
  const parts = payText.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  const payeeName = parts[0] ? cleanText(parts[0], 80) : null;
  const payeePhone = parts[1] ? cleanText(parts[1], 30) : null;
  if (!payeeName || !payeePhone || (payeePhone.match(/\d/g) ?? []).length < 7) {
    payFlows.set(userId, { actId });
    return reply('Формат: исм, телефон. Например: Алишер Каримов, +998901234567. Бекор қилиш: /cancel');
  }
  payFlows.delete(userId);
  return payActWithPayee(deps, chatId, userId, role, actId, payeeName, payeePhone);
}

// Pays an approved act to a named payee. Same checks for the chat flow and the Mini App form.
async function payActWithPayee(deps, chatId, userId, role, actId, payeeName, payeePhone) {
  const reply = (t) => deps.tg.sendMessage(chatId, t);
  const { db } = deps;
  const act = db.getAct(actId);
  const err = actPayBlock(deps, act, userId, role);
  if (err) return reply(err);
  const contract = db.getContractById(act.contract_id);
  if (!db.markActPaid(actId, userId)) return reply('Оплата не записана. Проверьте статус акта.');
  const payId = db.createPayment({
    contract_id: contract.id, act_id: actId, kind: 'act', amount: act.amount,
    note: `Act #${actId}: ${act.description}`, created_by: userId, payee_name: payeeName, payee_phone: payeePhone,
  });
  db.audit(userId, 'act.pay', `#${actId} payment #${payId} to ${payeeName}`);
  const status = await syncPayment(deps, payId);
  await deps.tg.sendMessage(act.submitted_by, `Акт #${actId} по ${contract.code} оплачен ${stampAt(deps)}. МойСклад: ${status}.`).catch(() => {});
  return reply(`Акт #${actId} по ${contract.code} оплачен ${stampAt(deps)}: ${money(act.amount, deps.cfg.currency)}.\n` +
    `Получил: ${payeeName}, тел. ${payeePhone}. МойСклад: ${status}.`);
}

// Receipt of a lot: one delivery note, several items. Price from the contract. Over the agreed quantity:
// warn, then (on confirm) add an extra line per item and raise the contract total.
async function saveReceiptLot(deps, msg, role, f) {
  const chat = msg.chat.id;
  const reply = (text) => deps.tg.sendMessage(chat, text);
  const { db, cfg } = deps;
  const cur = cfg.currency;
  if (!can(role, 'delivery.add')) return reply('Нет доступа.');
  if (db.dayClose(f.date)) return reply(`День ${f.date} уже закрыт. Запись в закрытый день не принимается. Обратитесь к бухгалтеру.`);
  const contract = db.getContract(f.contract);
  if (!contract) return reply('Поставку записывают к договору на поставку материалов. Выберите договор.');
  if (contract.type !== 'supply') {
    return reply(`Договор ${contract.code} — на услуги. Поставку можно записать только к договору на поставку материалов.`);
  }
  if (contract.status !== 'active') return reply(contractNotActiveText(contract));
  const supplier = db.findSupplierById(contract.supplier_id);
  if (db.findDeliveryNote(supplier.id, f.note_no)) {
    return reply(`Накладная ${f.note_no} от ${supplier.name} уже внесена. Повторно записать нельзя.`);
  }

  const citems = db.contractItems(contract.id);
  if (!citems.length) return reply(`В договоре ${contract.code} нет позиций. Сначала добавьте позиции в договор.`);
  // Framework contract: a price list with no volume cap, so every receipt is accepted at the contract price.
  const rows = [];
  for (const it of f.items) {
    const base = findItem(citems, it.item);
    if (!base) return reply(`В договоре ${contract.code} нет позиции «${it.item}». Выберите позицию из списка договора.`);
    const mat = db.findMaterial(base.name);
    const materialId = mat ? mat.id : db.insertMaterial(base.name, null);
    const amount = Math.round(it.qty * base.unit_price);
    const id = db.insertDelivery({
      supplier_id: supplier.id, material_id: materialId, qty: it.qty, unit: base.unit, amount,
      note_no: f.note_no, delivered_on: f.date, duplicate_ok: 0, created_by: msg.from.id,
      note: f.note, contract_id: contract.id, line_id: null, contract_item_id: base.id,
    });
    rows.push({ id, name: base.name, qty: it.qty, unit: base.unit, price: base.unit_price, amount });
  }
  const total = rows.reduce((sum, r) => sum + r.amount, 0);
  db.audit(msg.from.id, 'receipt.lot', `${contract.code} ${f.note_no} ${rows.length} items ${total}`);
  const bal = db.supplierBalances().find((x) => x.id === supplier.id);
  return reply(`Накладная ${f.note_no} записана ${stampAt(deps)} по ${contract.code} (${supplier.name}), позиций: ${rows.length}. Строки: ${rows.map((r) => '#' + r.id).join(', ')}.\n` +
    rows.map((r) => `• ${r.name}: ${fmtQty(r.qty)} ${r.unit} × ${money(r.price, cur)} = ${money(r.amount, cur)}`).join('\n') +
    `\nИтого по накладной: ${money(total, cur)}\nДолг поставщику: ${money(bal.received - bal.paid, cur)}` +
    '');
}

// Act for a team with no contract. Marked "без договора"; needs the same foreman, admin and payer steps before any payment.
async function saveNoContractAct(deps, msg, role, f) {
  const chat = msg.chat.id;
  const reply = (text) => deps.tg.sendMessage(chat, text);
  const { db, cfg } = deps;
  const cur = cfg.currency;
  const matched = findCounterparty(db, f.provider.phone);
  const name = matched ? matched.contractor : f.provider.name;
  const matchNote = matched && matched.contractor !== f.provider.name
    ? ` Телефон уже есть у контрагента «${matched.contractor}», использован он.` : '';
  let c = db.findNoContract(name);
  if (!c) {
    const n = db.countNoContracts() + 1;
    const code = `NC-${String(n).padStart(4, '0')}`;
    const id = db.createContract({
      code, name: 'Без договора', contractor: name, total: 0, status: 'active', created_by: msg.from.id,
      note: 'Без договора', type: 'service', phone: f.provider.phone, doc_date: localDayKey(new Date(), cfg.timeZone),
      no_contract: 1, id_no: f.provider.id_no, inn: f.provider.inn,
    });
    c = db.getContractById(id);
  }
  const lines = f.items.map((l) => ({ name: l.item, unit: l.unit, qty: l.qty, unit_price: l.unit_price, amount: Math.round(l.qty * l.unit_price) }));
  const amount = lines.reduce((sum, l) => sum + l.amount, 0);
  const summary = lines.map((l) => `${l.name} ${fmtQty(l.qty)} ${l.unit}`).join('; ') + (f.text ? `. ${f.text}` : '');
  const id = db.createAct({ contract_id: c.id, description: summary.slice(0, 300), amount, photo_file_id: null, submitted_by: msg.from.id });
  db.insertActLines(id, lines.map((l) => ({ contract_item_id: null, ...l })));
  db.audit(msg.from.id, 'act.submit', `#${id} ${c.code} (без договора) ${amount} ${lines.length} lines`);
  await notifyForemenOfAct(deps, db.getAct(id), c);
  return reply(`Акт #${id} без договора (${name}) ${c.code} на ${money(amount, cur)} (${lines.length} поз.) создан ${stampAt(deps)}.${matchNote} ` +
    'Прораб подтверждает выполнение, администратор утверждает. Оплата возможна только после обоих подтверждений.');
}

// Work act with several lines. Unit price comes from the contract. Over budget: warning, as for one-line acts.
async function saveActLines(deps, msg, role, f) {
  const chat = msg.chat.id;
  const reply = (text) => deps.tg.sendMessage(chat, text);
  const { db, cfg } = deps;
  const cur = cfg.currency;
  if (!can(role, 'act.submit')) return reply('Нет доступа.');
  if (f.noContract) return saveNoContractAct(deps, msg, role, f);
  const c = db.getContract(f.code);
  if (!c) return reply(`Договор ${f.code} не найден.`);
  if (c.status !== 'active') return reply(contractNotActiveText(c));
  if (c.type === 'supply') return reply(`Договор ${c.code} — на поставку материалов. Акты бывают только по договорам на услуги.`);
  const citems = db.contractItems(c.id);
  const lines = [];
  for (const ln of f.items) {
    const base = findItem(citems, ln.item);
    if (!base) return reply(`В договоре ${c.code} нет работы «${ln.item}». Выберите работу из списка договора.`);
    lines.push({ base, qty: ln.qty, amount: Math.round(ln.qty * base.unit_price) });
  }
  const amount = lines.reduce((sum, l) => sum + l.amount, 0);
  const summary = lines.map((l) => `${l.base.name} ${fmtQty(l.qty)} ${l.base.unit}`).join('; ') + (f.text ? `. ${f.text}` : '');
  const id = db.createAct({ contract_id: c.id, description: summary.slice(0, 300), amount, photo_file_id: null, submitted_by: msg.from.id });
  db.insertActLines(id, lines.map((l) => ({
    contract_item_id: l.base.id, name: l.base.name, unit: l.base.unit, qty: l.qty, unit_price: l.base.unit_price, amount: l.amount,
  })));
  db.audit(msg.from.id, 'act.submit', `#${id} ${c.code} ${amount} ${lines.length} lines`);
  await notifyForemenOfAct(deps, db.getAct(id), c);
  const budget = checkBudget(c.total, db.spent(c.id), amount);
  const warn = budget.ok ? '' : '\nВнимание: сумма больше остатка бюджета. Сначала администратор должен повысить бюджет.';
  return reply(`Акт #${id} по ${c.code} на ${money(amount, cur)} (${lines.length} поз.) создан ${stampAt(deps)}. Прораб должен подтвердить выполнение, потом акт уйдёт администратору.${warn}`);
}

// Payment to a supplier. Gets a receipt number. Warns if it is over the debt or a possible duplicate.
async function savePayment(deps, msg, role, f) {
  const chat = msg.chat.id;
  const reply = (text) => deps.tg.sendMessage(chat, text);
  const { db, cfg } = deps;
  const cur = cfg.currency;
  if (!can(role, 'payment.add')) return reply('Нет доступа.');
  if (db.dayClose(f.date)) return reply(`День ${f.date} уже закрыт. Запись в закрытый день не принимается. Обратитесь к бухгалтеру.`);

  if (f.contract) {
    const contract = db.getContract(f.contract);
    if (!contract || contract.type !== 'supply') {
      return reply('Оплата поставщику привязывается к договору на поставку материалов. Выберите договор.');
    }
    if (!f.payee_name || !f.payee_phone) {
      return reply('Укажите, кому оплачено: имя получателя и телефон. Иногда деньги получает представитель поставщика.');
    }
    const csup = db.findSupplierById(contract.supplier_id);
    const received = db.contractReceived(contract.id);
    const owedC = received - db.contractPaidToSupplier(contract.id);
    // Hard rules: no payment without a receipt, and never more than what was received.
    if (received <= 0) {
      return reply(`Оплата невозможна: по ${contract.code} нет приёмки (накладной). Сначала запишите поставку.`);
    }
    if (f.amount > owedC) {
      return reply(`Оплата невозможна: по ${contract.code} принято на ${money(received, cur)}, уже оплачено ${money(received - owedC, cur)}, долг ${money(owedC, cur)}. Оплата больше долга не принимается.`);
    }
    const warns = [];
    const same = db.findSamePayment(csup.id, f.date, f.amount);
    if (same.length) warns.push(`Похожая оплата уже есть: ${receiptNo(same[0].id)}, ${money(same[0].amount, cur)}, ${same[0].paid_on}.`);
    if (warns.length && !f.confirm) {
      return reply(`${warns.join('\n')}\nЕсли запись верна, отправьте форму снова с подтверждением.`);
    }
    const pid = db.insertSupplierPayment({
      supplier_id: csup.id, contract_id: contract.id, amount: f.amount, note: f.note, paid_on: f.date,
      duplicate_ok: warns.length ? 1 : 0, created_by: msg.from.id, payee_name: f.payee_name, payee_phone: f.payee_phone,
    });
    db.audit(msg.from.id, 'payment.add', `${receiptNo(pid)} ${contract.code} ${csup.name} ${f.amount}`);
    return reply(`Оплата ${receiptNo(pid)} ${stampAt(deps)} по ${contract.code} записана: ${money(f.amount, cur)} → ${csup.name}.\n` +
      `Получил: ${f.payee_name}, тел. ${f.payee_phone}. Квитанцию подпишет получатель.\n` +
      `Долг по договору после оплаты: ${money(owedC - f.amount, cur)}.`);
  }

  return reply('Оплата поставщику только по договору на поставку и после приёмки. Выберите договор.');
}

// Balances per supplier (received, paid, owed) and per material (main item with its substitutes).
async function saveSalary(deps, msg, role, f) {
  const reply = (t) => deps.tg.sendMessage(msg.chat.id, t);
  if (!can(role, 'salary.add')) return reply('Нет доступа.');
  const id = deps.db.createSalary({ project: f.project ?? DEFAULT_PROJECT, staff: f.staff, amount: f.amount, created_by: msg.from.id });
  deps.db.audit(msg.from.id, 'salary.add', `#${id} ${f.amount}`);
  const proj = projectByKey(f.project ?? DEFAULT_PROJECT);
  return reply(`Ходим маоши #${id} ёзилди: ${money(f.amount, deps.cfg.currency)} · ${f.staff}${proj ? ` · ${proj.name}` : ''}.`);
}

function buildBalances(deps) {
  const { db, cfg } = deps;
  const cur = cfg.currency;
  const sup = db.supplierBalances();
  const mats = db.materialTotals();
  const lines = ['Поставщики: получено / оплачено / долг'];
  if (!sup.length) lines.push('  пока нет');
  for (const s of sup) lines.push(`${s.name}: ${money(s.received, cur)} / ${money(s.paid, cur)} / долг ${money(s.received - s.paid, cur)}`);
  lines.push('', 'Материалы (поставлено):');
  if (!mats.length) lines.push('  пока нет');
  for (const m of mats) lines.push(`${m.name}: ${m.qty} ${m.unit} · ${money(m.amount, cur)} · поставок ${m.n}`);
  return lines.join('\n');
}

// Accountant's check of one day: every delivery with its note number, every payment with its receipt.
// Entries marked ❗ were saved after a duplicate warning and need a look.
function buildDailyClose(deps, dayKey) {
  const { db, cfg } = deps;
  const cur = cfg.currency;
  const dayStart = startOfLocalDay(new Date(`${dayKey}T12:00:00Z`), cfg.timeZone);
  const since = dayStart.toISOString();
  const until = new Date(dayStart.getTime() + 86_400_000).toISOString();
  const dels = db.deliveriesOn(dayKey);
  const pays = db.paymentsOn(dayKey);
  const acts = db.actsBetween(since, until);
  const svcPays = db.servicePaymentsBetween(since, until);
  const extra = db.linesOn(dayKey);
  const closed = db.dayClose(dayKey);
  const flagged = [...dels, ...pays].filter((x) => x.duplicate_ok).length;
  const out = [`Сверка за ${dayKey}`, '', `Поставки (партии): ${dels.length}`];
  if (!dels.length) out.push('  нет');
  for (const d of dels) {
    out.push(`${d.duplicate_ok ? '❗' : '✓'} ${d.contract_code ?? '—'} · ${d.supplier}: ${d.material} ${d.qty} ${d.unit}, ` +
      `${money(d.amount, cur)}, накладная ${d.note_no}${d.line_id ? ` (доп. строка #${d.line_id})` : ''}`);
  }
  if (extra.length) {
    out.push('', 'Доп. строки договоров:');
    for (const l of extra) out.push(`  #${l.id} ${l.code} · ${l.name}: ${money(l.amount, cur)}${l.ref_line_id ? ` (к строке #${l.ref_line_id})` : ''}`);
  }
  out.push('', `Акты: ${acts.length}`);
  if (!acts.length) out.push('  нет');
  for (const a of acts) {
    const st = a.status === 'approved' ? 'утверждён' : a.status === 'rejected' ? 'отклонён' : 'на утверждении';
    out.push(`  #${a.id} ${a.code}: ${money(a.amount, cur)} · ${st}`);
  }
  out.push('', `Оплаты поставщикам: ${pays.length}`);
  if (!pays.length) out.push('  нет');
  for (const p of pays) {
    out.push(`${p.duplicate_ok ? '❗' : '✓'} ${receiptNo(p.id)} ${p.contract_code ?? '—'} · ${p.supplier}: ${money(p.amount, cur)}${p.note ? ` (${p.note})` : ''}`);
  }
  out.push('', `Оплаты по актам и расходам: ${svcPays.length}`);
  if (!svcPays.length) out.push('  нет');
  for (const p of svcPays) out.push(`  ${p.code}: ${money(p.amount, cur)}${p.note ? ` · ${p.note}` : ''}`);
  out.push('', 'Договоры:');
  const active = db.listContracts().filter((c) => c.status === 'active');
  if (!active.length) out.push('  нет');
  for (const c of active) {
    const owed = contractOwed(c);
    const late = isLate(c, dayKey) ? ' ⏰ просрочено (срок + 15 дней)' : '';
    const volume = c.type === 'supply' ? `получено ${money(c.received, cur)}` : `акты ${money(c.approvedActs, cur)}`;
    out.push(`  ${c.code} ${c.name} [${c.type === 'supply' ? 'поставка' : 'услуги'}]: ${contractPayStatus(c)}; ` +
      `${volume}, оплачено ${money(c.paid, cur)}, долг ${money(owed, cur)}${late}`);
  }
  out.push('');
  if (closed) out.push('✓ День закрыт.');
  else if (flagged) out.push(`❗ Не закрыт. Отмеченных записей: ${flagged}. Проверьте их.`);
  else out.push('❗ Не закрыт. Если всё сверено с бумагами, нажмите «Закрыть день».');
  return out.join('\n');
}

// Ids of everyone whose role carries the permission (used for payment notices).
function holdersOf(cfg, perm) {
  return [...cfg.roles].filter(([, role]) => can(role, perm)).map(([id]) => id);
}

// "Новый договор" step-by-step entry. Kept in memory: a restart cancels an unfinished entry.
const contractFlows = new Map(); // userId -> { index, data }
const payFlows = new Map(); // userId -> { actId }: waiting for the payee of an act payment
const CONTRACT_STEPS = [
  { key: 'code', ask: 'Введите код договора (например K1):' },
  { key: 'name', ask: 'Введите название договора:' },
  { key: 'contractor', ask: 'Введите подрядчика:' },
  { key: 'total', ask: 'Введите сумму договора в UZS (целое число, например 500000000):' },
];

// Contract text for signature: number, date, parties, items with prices, total, payment term, signature lines.
function contractDocument(c, items, cur) {
  const title = c.type === 'supply' ? 'Договор поставки материалов' : 'Договор оказания услуг';
  const party = c.type === 'supply' ? 'Поставщик' : 'Подрядчик';
  const lines = [`${title} № ${c.code}`, `Дата: ${c.doc_date ?? '—'} ${c.created_at ? stampIso(c.created_at) : ''}`.trimEnd(), '', `${party}: ${c.contractor}`];
  if (c.phone) lines.push(`Телефон: ${c.phone}`);
  if (items.length) {
    lines.push('', 'Позиции:');
    items.forEach((it, i) => lines.push(`${i + 1}. ${it.name}: ${it.qty} ${it.unit} × ${money(it.unit_price, cur)} = ${money(it.amount, cur)}`));
  }
  lines.push('', `Итого: ${money(c.total, cur)}`);
  if (c.due_date) lines.push(`Срок оплаты (устная договорённость): ${c.due_date}, отсрочка 15 дней`);
  if (c.note) lines.push(`Примечание: ${c.note}`);
  lines.push('', 'Подпись заказчика: ____________        Подпись исполнителя: ____________');
  return lines.join('\n');
}

// Next automatic contract number: SUP-0001 for supply, SRV-0001 for services.
function nextContractCode(db, type) {
  const prefix = type === 'supply' ? 'SUP' : 'SRV';
  let n = db.countContracts(type) + 1;
  while (db.getContract(`${prefix}-${String(n).padStart(4, '0')}`)) n += 1;
  return `${prefix}-${String(n).padStart(4, '0')}`;
}

// Shared by the /contract command and the button flow, so the rules stay in one place.
// Admin contracts are active at once. Any other role's contract is pending until an admin approves it.
// Counterparties are matched on the last 7 digits of the phone, so +998, spaces and dashes do not matter.
const last7 = (phone) => {
  const d = String(phone ?? '').replace(/\D/g, '');
  return d.length >= 7 ? d.slice(-7) : null;
};
// Returns the existing counterparty with the same phone, or null. The first one entered wins.
function findCounterparty(db, phone) {
  const key = last7(phone);
  if (!key) return null;
  return db.counterpartyPhones().find((c) => last7(c.phone) === key) ?? null;
}

async function saveContract(deps, chatId, userId, role, p) {
  const reply = (t, extra) => deps.tg.sendMessage(chatId, t, extra);
  const allowed = can(role, 'contract.propose') || (p.from_receipt && can(role, 'delivery.add'));
  if (!allowed) return reply('Договоры создаёт только администратор или контролёр.');
  const type = p.type ?? 'service';
  const matched = findCounterparty(deps.db, p.phone);
  const matchNote = matched && matched.contractor !== p.contractor
    ? `\nТелефон уже есть у контрагента «${matched.contractor}». Использован он, не новый.` : '';
  if (matched) p.contractor = matched.contractor;
  if (!p.code) p.code = nextContractCode(deps.db, type);
  if (deps.db.getContract(p.code)) return reply(`Договор ${p.code} уже существует.`);
  const isAdmin = can(role, 'contract.create');
  const status = isAdmin ? 'active' : 'pending';
  const supplier_id = type === 'supply'
    ? (deps.db.findSupplier(p.contractor)?.id ?? deps.db.insertSupplier(p.contractor))
    : null;
  const doc_date = localDayKey(new Date(), deps.cfg.timeZone);
  const id = deps.db.createContract({ ...p, type, status, created_by: userId, supplier_id, phone: p.phone ?? null, doc_date });
  if (p.items) {
    deps.db.insertContractItems(id, p.items);
    for (const it of p.items) deps.db.rememberItem(it.name, type === 'supply' ? 'material' : 'service', it.unit);
  }
  deps.db.audit(userId, 'contract.create', `${p.code} ${p.total} ${status}`);
  const cur = deps.cfg.currency;
  const c = deps.db.getContract(p.code);
  const doc = contractDocument(c, deps.db.contractItems(id), cur);
  if (isAdmin) return reply(`Договор ${p.code} создан ${stampAt(deps)} (#${id}).${matchNote}\n\n${doc}`);

  const text = `Новый договор #${id} ждёт утверждения\n${p.code} ${p.name}\nПодрядчик: ${p.contractor}\n` +
    `Сумма: ${money(p.total, cur)}`;
  const extra = { reply_markup: { inline_keyboard: [[
    { text: 'Утвердить', callback_data: `contract:approve:${id}`, style: 'success' },
    { text: 'Отклонить', callback_data: `contract:reject:${id}`, style: 'danger' },
  ]] } };
  for (const aid of adminIds(deps.cfg)) {
    deps.tg.sendMessage(aid, text, extra).catch((e) => console.error('notify approver failed', aid, e.message));
  }
  return reply(`Договор ${p.code} отправлен на утверждение. До утверждения по нему нельзя вносить акты и расходы.\n\n${doc}`);
}

async function contractFlowStep(deps, chatId, userId, role, text) {
  const reply = (t) => deps.tg.sendMessage(chatId, t);
  if (!can(role, 'contract.propose')) {
    contractFlows.delete(userId);
    return reply('Нет доступа.');
  }
  const flow = contractFlows.get(userId);
  const step = CONTRACT_STEPS[flow.index];
  let value;
  if (step.key === 'code') {
    const code = text.toUpperCase();
    if (!isValidCode(code)) return reply('Код: латинские буквы, цифры или дефис, до 20 знаков. Введите ещё раз:');
    if (deps.db.getContract(code)) return reply(`Договор ${code} уже существует. Введите другой код:`);
    value = code;
  } else if (step.key === 'total') {
    value = parseAmount(text);
    if (value === null) return reply('Сумма — целое число в UZS, например 500000000. Введите ещё раз:');
  } else {
    if (!text || text.length > 200) return reply('Введите текст (до 200 знаков):');
    value = text;
  }
  flow.data[step.key] = value;
  flow.index += 1;
  if (flow.index < CONTRACT_STEPS.length) return reply(CONTRACT_STEPS[flow.index].ask);
  contractFlows.delete(userId);
  const p = { code: flow.data.code, name: flow.data.name, contractor: flow.data.contractor, total: flow.data.total };
  return saveContract(deps, chatId, userId, role, p);
}

// Blocks acts and expenses on a contract that an admin has not approved.
function contractNotActiveText(c) {
  return c.status === 'pending'
    ? `Договор ${c.code} ещё не утверждён. Акты и расходы по нему пока нельзя вносить.`
    : `Договор ${c.code} отклонён. Акты и расходы по нему нельзя вносить.`;
}

// Button menu for the team. Nobody needs to type commands.
// The Mini App URL carries the contract list and the form type, so the form
// shows contracts as buttons instead of asking for codes.
// Form kinds a role may open from the Mini App home tiles.
function formKinds(role) {
  const map = [['contract', 'contract.propose'], ['act', 'act.submit'], ['report', 'act.submit'],
    ['delivery', 'delivery.add'], ['payment', 'payment.add'], ['expense', 'expense.add'], ['salary', 'salary.add']];
  return map.filter(([, perm]) => can(role, perm)).map(([k]) => k);
}

// Buttons of one project. Every button takes the project's colour and emoji, and every form
// link carries the project key, name and colour, so the form opens for that project only.
function withStyle(btn, style) { return style ? { ...btn, style } : btn; }

function projectRows() {
  const btns = PROJECTS.map((p) => withStyle({ text: `${p.emoji} ${p.name}`, callback_data: `proj:${p.key}` }, p.style));
  return [btns.slice(0, 2), btns.slice(2)];
}

function menuKeyboard(role, deps, allContracts, proj) {
  const rows = [];
  const base = deps.cfg.appUrl;
  const contracts = allContracts.filter((c) => c.project === proj.key && c.status === 'active' && !c.no_contract);
  const pjq = { pj: proj.key, pn: proj.name, pc: proj.hex };
  const contractParam = contracts.map((c) => `${c.code}|${c.name}`).join(';').slice(0, 1500);
  const reportParam = ['ALL|Весь объект', ...contracts.map((c) => `${c.code}|${c.name}`)].join(';').slice(0, 1500);
  const listParam = (names) => names.join(';').slice(0, 1500);
  const listOf = (rows) => rows.map((c) => `${c.code}|${c.name}`).join(';').slice(0, 1500);
  const serviceParam = listOf(contracts.filter((c) => c.type !== 'supply'));
  const supplyParam = listOf(contracts.filter((c) => c.type === 'supply'));
  // Items of each contract with its unit and agreed price: CODE|item|unit|price
  const itemsOf = (type) => contracts.filter((c) => c.type === type)
    .flatMap((c) => deps.db.contractItems(c.id).map((it) => `${c.code}|${it.name}|${it.unit}|${it.unit_price}`))
    .join(';').slice(0, 1500);
  const appBtn = (label, kind, extra = {}) => withStyle({
    text: `${proj.emoji} ${label}`,
    web_app: { url: `${base}?${new URLSearchParams({ kind, ...pjq, ...extra }).toString()}` },
  }, proj.style);
  const cbBtn = (label, callback_data) => withStyle({ text: `${proj.emoji} ${label}`, callback_data }, proj.style);
  const kinds = formKinds(role);
  if (base && kinds.length) {
    rows.push([appBtn('Бош саҳифа', 'home', {
      k: kinds.join(','), c: contractParam, r: reportParam, sv: serviceParam, sp: supplyParam,
      ws: itemsOf('supply'), wv: itemsOf('service'),
      ci: listParam(deps.db.listCatalogNames()),
      s: listParam(deps.db.listSupplierNames()), m: listParam(deps.db.listMaterialNames()),
    })]);
  }
  // Same names and order as the Mini App home screen.
  const add = (ok, btn) => { if (ok) rows.push([btn]); };
  const ci = listParam(deps.db.listCatalogNames());
  const unpaid = listParam(deps.db.approvedUnpaidActs().filter((a) => a.project === proj.key)
    .map((a) => `${a.id}|Акт #${a.id} · ${a.code} · ${money(a.amount, deps.cfg.currency)}`));
  add(base && can(role, 'contract.propose'), appBtn('Договор (Келишув) - Товар', 'contract', { type: 'supply', ci }));
  add(base && can(role, 'contract.propose'), appBtn('Договор (Келишув) - Хизмат', 'contract', { type: 'service', ci }));
  add(base && can(role, 'delivery.add'), appBtn('Приемка (Кабул килиш) - Товар', 'delivery', { sp: supplyParam, ws: itemsOf('supply') }));
  add(base && can(role, 'act.submit'), appBtn('Приемка (Кабул килиш) - Хизмат', 'act', { sv: serviceParam, wv: itemsOf('service') }));
  add(base && can(role, 'payment.add'), appBtn('Оплата (Тулов) - Товар', 'payment', { sp: supplyParam }));
  add(base && can(role, 'payment.add'), appBtn('Оплата (Тулов) - Хизмат', 'actpay', { aa: unpaid }));
  add(base && can(role, 'act.submit'), appBtn('Отчет за день (Кунлик Хисобот)', 'report', { c: reportParam }));
  add(base && can(role, 'expense.add'), appBtn('Бошқа харажатлар', 'expense', { c: contractParam }));
  for (const cat of Object.keys(EXPENSE_CATS)) {
    add(base && can(role, 'expense.add'), appBtn(EXPENSE_CATS[cat], 'expense', { c: contractParam, cat }));
  }
  add(base && can(role, 'salary.add'), appBtn('Ходимлар маоши', 'salary', {}));
  if (can(role, 'view')) {
    rows.push([cbBtn('Сводка', 'menu:dashboard'), cbBtn('Договоры', `menu:contracts:${proj.key}`)]);
  }
  if (can(role, 'close.day')) {
    rows.push([cbBtn('Поставщики', 'menu:balances'), cbBtn('Сверка дня', 'menu:close')]);
  }
  rows.push([{ text: '← Проекты', callback_data: 'menu:projects' }]);
  return rows;
}

// Sets the bot's menu button (the button left of the text field) to open the Mini App.
// Telegram opens a Mini App only when a user taps a button, so /start sends the form buttons too.
async function setupMenuButton(deps) {
  const base = deps.cfg.appUrl;
  if (!base) return false;
  await deps.tg.call('setChatMenuButton', {
    menu_button: { type: 'web_app', text: 'Формы', web_app: { url: base } },
  });
  return true;
}

// First page: the four projects. Nothing else is shown until a project is chosen (and its code entered).
async function sendMenu(chatId, role, deps, intro = 'Выберите проект.') {
  return deps.tg.sendMessage(chatId, intro, { reply_markup: { inline_keyboard: projectRows() } });
}

// Second page: the eight form tiles of one project.
async function sendProjectMenu(chatId, role, deps, proj) {
  const rows = menuKeyboard(role, deps, deps.db.listContracts(), proj);
  const intro = rows.length > 1
    ? `${proj.emoji} ${proj.name}\nВыберите форму.`
    : `${proj.emoji} ${proj.name}\nДля вашей роли в этом проекте нет доступных форм.`;
  return deps.tg.sendMessage(chatId, intro, { reply_markup: { inline_keyboard: rows } });
}

// Users who chose a project that needs a code, and wait for the next message with it.
const pendingProject = new Map();

// A form from one project must not touch another project's contract, act or payment.
function projectMismatch(deps, f) {
  if (!f.project || f.kind === 'contract' || f.kind === 'supplier_contract') return null;
  const wrongOf = (c) => (c && c.project !== f.project
    ? `Договор ${c.code} относится к проекту «${projectByKey(c.project)?.name ?? c.project}». Откройте форму из этого проекта.`
    : null);
  if (f.kind === 'actpay') {
    const a = deps.db.getAct(f.act);
    return wrongOf(a && deps.db.getContractById(a.contract_id));
  }
  const codes = [f.contract, f.code].filter((x) => typeof x === 'string' && x && x !== 'ALL');
  for (const code of codes) {
    const bad = wrongOf(deps.db.getContract(code));
    if (bad) return bad;
  }
  return null;
}

async function handleUpdate(update, deps) {
  if (update.callback_query) return handleCallback(update.callback_query, deps);

  let msg = update.message;
  if (!msg?.from) return;
  const chatId = msg.chat.id;
  const reply = (text, extra) => deps.tg.sendMessage(chatId, text, extra);

  const role = deps.cfg.roles.get(msg.from.id);
  if (!role) {
    return reply(`Доступ закрыт. Ваш Telegram ID: ${msg.from.id}. Попросите владельца добавить его в ROLE_IDS.`);
  }

  // Mini App form submitted via Telegram.WebApp.sendData(). Turn it into the
  // same /act or /expense command, so the rules and messages stay in one place.
  if (msg.web_app_data) {
    const f = parseWebAppData(msg.web_app_data.data, localDayKey(new Date(), deps.cfg.timeZone));
    if (!f) return reply('Данные формы не прошли проверку. Проверьте поля и заполните форму заново.');
    const wrong = projectMismatch(deps, f);
    if (wrong) return reply(wrong);
    if (f.kind === 'report') return saveReport(deps, msg, role, f);
    if (f.kind === 'delivery' && f.lot) return saveReceiptLot(deps, msg, role, f);
    if (f.kind === 'delivery') return saveDelivery(deps, msg, role, f);
    if (f.kind === 'act' && f.lines) return saveActLines(deps, msg, role, f);
    if (f.kind === 'payment') return savePayment(deps, msg, role, f);
    if (f.kind === 'salary') return saveSalary(deps, msg, role, f);
    if (f.kind === 'contract') return saveContract(deps, chatId, msg.from.id, role, f);
    if (f.kind === 'supplier_contract') return saveContract(deps, chatId, msg.from.id, role, f);
    if (f.kind === 'actpay') return payActWithPayee(deps, chatId, msg.from.id, role, f.act, f.payee_name, f.payee_phone);
    msg = { ...msg, web_app_data: undefined, text: `/${f.kind} ${f.code} ${f.amount} ${f.text}`, caption: undefined };
    return handleUpdate({ message: msg }, deps);
  }

  if (payFlows.has(msg.from.id) && msg.text && !msg.text.trim().startsWith('/')) {
    return completeActPayment(deps, chatId, msg.from.id, role, payFlows.get(msg.from.id).actId, msg.text.trim());
  }
  const text = (msg.text ?? msg.caption ?? '').trim();
  if (text.startsWith('/')) { contractFlows.delete(msg.from.id); payFlows.delete(msg.from.id); } // a command cancels an unfinished entry
  else if (contractFlows.has(msg.from.id)) return contractFlowStep(deps, chatId, msg.from.id, role, text);
  // Waiting for the 4-digit code of a project chosen on the first page.
  if (!text.startsWith('/') && pendingProject.has(msg.from.id)) {
    const proj = projectByKey(pendingProject.get(msg.from.id));
    if (text === deps.cfg.projectCodes.get(proj.key)) {
      pendingProject.delete(msg.from.id);
      return sendProjectMenu(chatId, role, deps, proj);
    }
    return reply(`Код неверный. Введите 4-значный код проекта «${proj.name}» или нажмите /start.`);
  }
  const m = text.match(/^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/);
  if (!m) return sendMenu(chatId, role, deps); // любое обычное сообщение показывает кнопки
  const cmd = m[1].toLowerCase();
  const args = m[2].trim();
  const { db, cfg } = deps;
  const cur = cfg.currency;

  switch (cmd) {
    case 'start':
    case 'menu':
      pendingProject.delete(msg.from.id);
      return sendMenu(chatId, role, deps);

    case 'help':
      return reply(HELP(cur));

    case 'cancel':
      return sendMenu(chatId, role, deps, 'Отменено.');

    case 'contract': {
      if (!args.toLowerCase().startsWith('add ')) return reply('Формат: /contract add КОД | Название | Подрядчик | Сумма');
      if (!can(role, 'contract.propose')) return reply('Договоры создаёт только администратор или контролёр.');
      const p = parseContractArgs(args.slice(4));
      if (!p) return reply('Формат: /contract add КОД | Название | Подрядчик | Сумма\nПример: /contract add K1 | Каркас шоурума | ООО Али | 500000000');
      return saveContract(deps, chatId, msg.from.id, role, p);
    }

    case 'budget': {
      if (!can(role, 'budget.set')) return reply('Бюджет меняет только администратор.');
      const parts = args.split(/\s+/);
      const code = (parts[0] || '').toUpperCase();
      const total = Number(parts[1]);
      if (!code || !Number.isSafeInteger(total) || total <= 0) return reply('Формат: /budget КОД Сумма');
      if (!db.setTotal(code, total)) return reply(`Договор ${code} не найден.`);
      db.audit(msg.from.id, 'budget.set', `${code} ${total}`);
      return reply(`Бюджет ${code} установлен: ${money(total, cur)}.`);
    }

    case 'contracts': {
      if (!can(role, 'view')) return reply('Нет доступа.');
      const rows = db.listContracts();
      if (!rows.length) return reply('Договоров пока нет. Администратор: /contract add ...');
      return reply(rows.map((c) => contractListLine(c, cur)).join('\n\n'));
    }

    case 'status': {
      const code = args.split(/\s+/)[0]?.toUpperCase();
      const c = code && db.getContract(code);
      if (!c) return reply('Формат: /status КОД');
      const paid = db.spent(c.id);
      const recent = db.recentPayments(c.id, 5).map((p) =>
        `  #${p.id} ${money(p.amount, cur)} ${p.note} [МойСклад: ${p.ms_status}]`).join('\n') || '  нет';
      return reply(`${c.code} ${c.name}\nПодрядчик: ${c.contractor}\n${progressBar(paid, c.total)}\n` +
        `Всего ${money(c.total, cur)} · оплачено ${money(paid, cur)} · остаток ${money(c.total - paid, cur)}\n` +
        `Последние платежи:\n${recent}`);
    }

    case 'act': {
      if (!can(role, 'act.submit')) return reply('Нет доступа.');
      const p = parseEntryArgs(args);
      if (!p) return reply('Формат: /act КОД Сумма Описание\nМожно добавить фото с этой подписью.');
      const c = db.getContract(p.code);
      if (!c) return reply(`Договор ${p.code} не найден.`);
      if (c.status !== 'active') return reply(contractNotActiveText(c));
      if (c.type === 'supply') return reply(`Договор ${c.code} — на поставку материалов. Акты бывают только по договорам на услуги.`);
      const photo = msg.photo?.at(-1)?.file_id ?? null;
      const id = db.createAct({
        contract_id: c.id, description: p.text, amount: p.amount, photo_file_id: photo, submitted_by: msg.from.id,
      });
      db.audit(msg.from.id, 'act.submit', `#${id} ${c.code} ${p.amount}`);
      await notifyForemenOfAct(deps, db.getAct(id), c);
      const budget = checkBudget(c.total, db.spent(c.id), p.amount);
      const warn = budget.ok ? '' : `\nВнимание: сумма больше остатка бюджета. Сначала администратор должен повысить бюджет.`;
      return reply(`Акт #${id} по ${c.code} создан ${stampAt(deps)}. Прораб должен подтвердить выполнение, потом акт уйдёт администратору.${warn}`);
    }

    case 'expense': {
      if (!can(role, 'expense.add')) return reply('Нет доступа.');
      const p = parseEntryArgs(args);
      if (!p) return reply('Формат: /expense КОД Сумма Описание');
      const c = db.getContract(p.code);
      if (!c) return reply(`Договор ${p.code} не найден.`);
      if (c.status !== 'active') return reply(contractNotActiveText(c));
      const budget = checkBudget(c.total, db.spent(c.id), p.amount);
      if (!budget.ok) {
        return reply(`Отказано: превышен бюджет. Остаток ${money(budget.remaining, cur)}. Администратор может повысить его командой /budget.`);
      }
      const payId = db.createPayment({
        contract_id: c.id, kind: 'expense', amount: p.amount, note: p.text, created_by: msg.from.id,
      });
      db.audit(msg.from.id, 'expense.add', `#${payId} ${c.code} ${p.amount}`);
      const status = await syncPayment(deps, payId);
      return reply(`Расход #${payId} записан ${stampAt(deps)}: ${money(p.amount, cur)} по ${c.code}. МойСклад: ${status}.`);
    }

    case 'dashboard':
      if (!can(role, 'view')) return reply('Нет доступа.');
      return reply(buildDashboard(deps));

    case 'report': {
      if (!can(role, 'view')) return reply('Нет доступа.');
      const rows = db.listContracts();
      const total = rows.reduce((s, c) => s + c.total, 0);
      const paid = rows.reduce((s, c) => s + c.paid, 0);
      return reply(`Итог по компании\nДоговоры: ${rows.length}\nБюджет: ${money(total, cur)}\n` +
        `Оплачено: ${money(paid, cur)}\nОстаток: ${money(total - paid, cur)}\n` +
        `Актов на утверждении: ${db.pendingActs().length}\nОшибки МойСклад: ${db.failedSyncCount()}`);
    }

    case 'sync': {
      if (!can(role, 'sync.retry')) return reply('Повторять отправку может только администратор.');
      if (!deps.ms.configured) return reply('МойСклад не настроен (MS_TOKEN пуст). Платежи остаются в очереди.');
      const n = await syncPending(deps);
      return reply(`Отправлено платежей в МойСклад: ${n}.`);
    }

    default:
      return sendMenu(chatId, role, deps);
  }
}

async function handleCallback(cb, deps) {
  const answer = (text, alert = false) => deps.tg.answerCallbackQuery(cb.id, text, alert);
  const role = deps.cfg.roles.get(cb.from.id);
  const [kind, action, idStr] = (cb.data || '').split(':');
  if (kind === 'proj') {
    if (!role) return answer('Доступ закрыт.', true);
    const proj = projectByKey(action);
    if (!proj) return answer('Проект не найден.', true);
    await answer('');
    const chatId = cb.message.chat.id;
    if (!proj.needsCode) return sendProjectMenu(chatId, role, deps, proj);
    if (!deps.cfg.projectCodes.has(proj.key)) {
      return deps.tg.sendMessage(chatId, `Код проекта «${proj.name}» не задан. Владелец: добавьте PROJECT_CODES.`);
    }
    pendingProject.set(cb.from.id, proj.key);
    return deps.tg.sendMessage(chatId, `${proj.emoji} ${proj.name}\nВведите 4-значный код проекта.`);
  }
  if (kind === 'menu' && action === 'projects') {
    if (!role) return answer('Доступ закрыт.', true);
    await answer('');
    return sendMenu(cb.message.chat.id, role, deps);
  }
  if (kind === 'menu' && action === 'newcontract') {
    if (!can(role, 'contract.propose')) return answer('Нет доступа.', true);
    await answer('');
    contractFlows.set(cb.from.id, { index: 0, data: {} });
    return deps.tg.sendMessage(cb.message.chat.id, `${CONTRACT_STEPS[0].ask}\nОтмена: /cancel`);
  }
  if (kind === 'contract') {
    if (!can(role, 'act.approve')) return answer('Утверждать договоры может только администратор.', true);
    const id = Number(idStr);
    const c = deps.db.getContractById(id);
    if (!c || c.status !== 'pending') return answer('Уже решено или не найдено.', true);
    const newStatus = action === 'approve' ? 'active' : action === 'reject' ? 'rejected' : null;
    if (!newStatus) return answer('Неизвестное действие');
    deps.db.setContractStatus(id, newStatus);
    deps.db.audit(cb.from.id, `contract.${action}`, `#${id} ${c.code}`);
    const verb = newStatus === 'active' ? 'утверждён' : 'отклонён';
    if (c.created_by) {
      await deps.tg.sendMessage(c.created_by, `Договор ${c.code} ${verb} ${stampAt(deps)}.`).catch(() => {});
    }
    return answer(`Договор ${c.code} ${verb}`);
  }
  if (kind === 'menu') {
    if (!can(role, 'view')) return answer('Нет доступа.', true);
    await answer('');
    const chatId = cb.message.chat.id;
    if (action === 'dashboard') return deps.tg.sendMessage(chatId, buildDashboard(deps));
    if (action === 'contracts') {
      const proj = projectByKey(idStr);
      const rows = deps.db.listContracts().filter((c) => !proj || c.project === proj.key);
      if (!rows.length) return deps.tg.sendMessage(chatId, 'Договоров пока нет. Их добавляет администратор.');
      return deps.tg.sendMessage(chatId, rows.map((c) => contractListLine(c, deps.cfg.currency)).join('\n\n'));
    }
    if (action === 'balances') return deps.tg.sendMessage(chatId, buildBalances(deps));
    if (action === 'topay') {
      if (!can(role, 'payment.add')) return answer('Нет доступа.', true);
      const acts = deps.db.approvedUnpaidActs();
      if (!acts.length) return deps.tg.sendMessage(chatId, 'Утверждённых актов к оплате нет.');
      const rowsKb = acts.map((a) => [{
        text: `Оплатить #${a.id} ${a.code} · ${money(a.amount, deps.cfg.currency)}`, callback_data: `pay:pay:${a.id}`, style: 'success',
      }]);
      return deps.tg.sendMessage(chatId, 'Акты к оплате (утверждены администратором):', { reply_markup: { inline_keyboard: rowsKb } });
    }
    if (action === 'close') {
      if (!can(role, 'close.day')) return answer('Сверку делает бухгалтер или администратор.', true);
      const day = localDayKey(new Date(), deps.cfg.timeZone);
      const extra = deps.db.dayClose(day) ? {}
        : { reply_markup: { inline_keyboard: [[{ text: 'Закрыть день', callback_data: 'close:confirm', style: 'success' }]] } };
      return deps.tg.sendMessage(chatId, buildDailyClose(deps, day), extra);
    }
    return;
  }
  if (kind === 'close') {
    if (action !== 'confirm') return answer('Неизвестное действие');
    if (!can(role, 'close.day')) return answer('Закрывать день может бухгалтер или администратор.', true);
    const day = localDayKey(new Date(), deps.cfg.timeZone);
    if (deps.db.dayClose(day)) return answer('День уже закрыт.', true);
    deps.db.closeDay(day, cb.from.id);
    deps.db.audit(cb.from.id, 'day.close', day);
    await answer('День закрыт');
    return deps.tg.sendMessage(cb.message.chat.id, `День ${day} закрыт.`);
  }
  if (kind === 'pay') {
    if (action !== 'pay') return answer('Неизвестное действие');
    const actId = Number(idStr);
    const err = actPayBlock(deps, deps.db.getAct(actId), cb.from.id, role);
    if (err) return answer(err, true);
    payFlows.set(cb.from.id, { actId });
    await answer('Кимга тўланганини ёзинг');
    return deps.tg.sendMessage(cb.message.chat.id,
      `Акт #${actId}: ${money(deps.db.getAct(actId).amount, deps.cfg.currency)}.\nКимга тўланди? Ёзинг: исм, телефон\nНамуна: Алишер Каримов, +998901234567\nБекор қилиш: /cancel`);
  }
  if (kind !== 'act') return answer('Неизвестное действие');
  const actId = Number(idStr);
  const act = deps.db.getAct(actId);

  if (action === 'confirm') {
    if (!can(role, 'act.confirm')) return answer('Подтверждает выполнение прораб.', true);
    if (!act || act.status !== 'pending' || act.confirmed_at) return answer('Уже подтверждено или не найдено.', true);
    deps.db.confirmAct(actId, cb.from.id);
    deps.db.audit(cb.from.id, 'act.confirm', `#${actId}`);
    const contractC = deps.db.getContractById(act.contract_id);
    await notifyAdminsOfAct(deps, deps.db.getAct(actId), contractC);
    await deps.tg.sendMessage(act.submitted_by, `Акт #${actId} по ${contractC.code} подтверждён прорабом ${stampAt(deps)}. Отправлен администратору.`).catch(() => {});
    return answer('Подтверждено');
  }

  if (!can(role, 'act.approve')) return answer('Утверждать акты может только администратор.', true);
  if (!act || act.status !== 'pending') return answer('Уже решено или не найдено.', true);
  if (!act.confirmed_at) return answer('Нет подтверждения прораба. Сначала прораб подтверждает выполнение.', true);
  const contract = deps.db.getContractById(act.contract_id);
  const cur = deps.cfg.currency;

  if (action === 'reject') {
    deps.db.decideAct(actId, 'rejected', cb.from.id);
    deps.db.audit(cb.from.id, 'act.reject', `#${actId}`);
    await deps.tg.sendMessage(act.submitted_by, `Акт #${actId} по ${contract.code} отклонён ${stampAt(deps)}.`).catch(() => {});
    return answer('Отклонено');
  }

  if (action === 'approve') {
    // Acts for a team with no contract have no budget to check; the foreman and admin steps still apply.
    const budget = contract.no_contract ? { ok: true } : checkBudget(contract.total, deps.db.spent(contract.id), act.amount);
    if (!budget.ok) {
      return answer(`Превышен бюджет. Остаток ${money(budget.remaining, cur)}. Администратор должен повысить бюджет (/budget ${contract.code} Сумма).`, true);
    }
    deps.db.decideAct(actId, 'approved', cb.from.id);
    deps.db.audit(cb.from.id, 'act.approve', `#${actId}`);
    const msg = `Акт #${actId} по ${contract.code} (${money(act.amount, cur)}) утверждён ${stampAt(deps)}. Ожидает оплаты бухгалтера.`;
    await deps.tg.sendMessage(act.submitted_by, msg).catch(() => {});
    for (const id of holdersOf(deps.cfg, 'payment.add')) deps.tg.sendMessage(id, msg).catch(() => {});
    return answer('Утверждено. Ждёт оплаты бухгалтера.');
  }
  return answer('Неизвестное действие');
}
// ---- src/index.js ----

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const cfg = loadConfig();
  const deps = {
    cfg,
    db: openStore(cfg.dbPath),
    tg: createTelegram(cfg.botToken),
    ms: createMoySklad(cfg.ms),
    lastDashboardDay: null,
  };
  console.log(`Bot started. MoySklad ${deps.ms.configured ? 'enabled' : 'disabled (queued only)'}.`);

  // Retry failed MoySklad payments and post the daily dashboard every minute check.
  setInterval(() => {
    syncPending(deps).catch((e) => console.error('sync loop', e));
    postDailyDashboard(deps).catch((e) => console.error('dashboard loop', e));
  }, 60_000);

  // A leftover webhook makes getUpdates fail silently, so clear it before polling.
  await deps.tg.call('deleteWebhook', { drop_pending_updates: false }).catch((e) => console.error('deleteWebhook', e.message));
  await setupMenuButton(deps).catch((e) => console.error('setChatMenuButton failed (APP_URL must be https):', e.message));
  const me = await deps.tg.call('getMe').catch((e) => { console.error('getMe failed (check BOT_TOKEN):', e.message); return null; });
  if (me) console.log(`Connected as @${me.username}. Send /help to this bot.`);

  let offset = 0;
  for (;;) {
    try {
      const updates = await deps.tg.getUpdates(offset, 30);
      for (const u of updates) {
        offset = u.update_id + 1;
        console.log(`update ${u.update_id} from ${u.message?.from?.id ?? 'callback'}: ${u.message?.text ?? ''}`);
        try {
          await handleUpdate(u, deps);
        } catch (e) {
          console.error('update failed', u.update_id, e);
        }
      }
    } catch (e) {
      console.error('polling error', e.message);
      await sleep(3000);
    }
  }
}

// Start only when run directly (node bot.mjs), so the tests can import the functions.
const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export {
  loadConfig, openStore, parseWebAppData, parseAmount, parseQty, buildDashboard, buildBalances, buildDailyClose,
  saveDelivery, savePayment, handleUpdate, handleCallback, receiptNo, localDayKey, createMoySklad, setupMenuButton, formKinds, contractPayStatus, contractOwed, isLate,
};
