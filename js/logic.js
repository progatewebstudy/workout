// 画面に依存しない計算ロジック（テスト対象）

export const WARMUP = 'ウォームアップ';
export const DEFAULT_SETTINGS = { rotation: ['腕', '肩', '胸', '足', '背中'], skipWarmupParts: ['背中'], targetWeight: 70 };

/* ---------- 日付 ---------- */
export const pad2 = (n) => String(n).padStart(2, '0');
export const dateStr = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
// 時刻は秒まで残す（完了した同じ分に次のチェックを付けても区別できるように）
export const timeStr = (d = new Date()) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
export function addDays(ds, n) {
  const [y, m, d] = ds.split('-').map(Number);
  return dateStr(new Date(y, m - 1, d + n));
}
export function fmtDate(ds) {
  if (!ds) return '';
  const [y, m, d] = ds.split('-').map(Number);
  const w = '日月火水木金土'[new Date(y, m - 1, d).getDay()];
  return `${m}/${d}(${w})`;
}
export function normDate(v) {
  const m = String(v || '').trim().match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  return m ? `${m[1]}-${pad2(m[2])}-${pad2(m[3])}` : '';
}
export const num = (v) => (v === '' || v === null || v === undefined || isNaN(Number(v)) ? '' : Number(v));

/* ---------- 設定 ---------- */
export function normalizeSettings(raw = {}) {
  const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[,、\s]+/).filter(Boolean));
  return {
    rotation: raw.rotation ? list(raw.rotation) : DEFAULT_SETTINGS.rotation,
    skipWarmupParts: raw.skipWarmupParts != null ? list(raw.skipWarmupParts) : DEFAULT_SETTINGS.skipWarmupParts,
    targetWeight: Number(raw.targetWeight) || DEFAULT_SETTINGS.targetWeight,
    // 音声モードで開く Claude のプロジェクト（https://claude.ai/ で始まるときだけ使う）
    claudeProjectUrl: /^https:\/\/claude\.ai\/\S+$/.test(String(raw.claudeProjectUrl ?? '').trim()) ? String(raw.claudeProjectUrl).trim() : '',
  };
}

/* ---------- ローテーション（実施ベース） ---------- */
export function lastSession(sessions) {
  const s = sessions.map((x, i) => ({ x, i })).filter((o) => o.x.date);
  s.sort((a, b) => (a.x.date < b.x.date ? -1 : a.x.date > b.x.date ? 1 : a.i - b.i));
  return s.length ? s[s.length - 1].x : null;
}
export function nextPart(sessions, rotation) {
  const last = lastSession(sessions);
  if (!last) return rotation[0];
  const i = rotation.indexOf(last.part);
  return rotation[(i + 1) % rotation.length];
}
export const sessionsOn = (sessions, date) => sessions.filter((s) => s.date === date);

/* ---------- チェックリスト ---------- */
export function buildChecklist(menus, part, settings) {
  const sorted = [...menus].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  const toItem = (m) => ({ part: m.part, name: m.name, weight: num(m.weight), reps: num(m.reps), sets: Math.max(1, Number(m.sets) || 1), note: m.note || '' });
  const groups = [];
  if (!settings.skipWarmupParts.includes(part)) groups.push({ part: WARMUP, items: sorted.filter((m) => m.part === WARMUP).map(toItem) });
  groups.push({ part, items: sorted.filter((m) => m.part === part).map(toItem) });
  return groups.filter((g) => g.items.length);
}
export const checkKey = (name, set) => `${name}#${set}`;

/** その日のチェック済みセット。完了後に記録したものだけを数える（完了でチェックが消える） */
/** 今日のチェックとして数えるログ（その日の完了時刻より後のもの） */
function activeLogs(logs, sessions, date) {
  const done = sessionsOn(sessions, date).map((s) => s.completedAt || '99:99');
  // "17:50"（秒なし）の完了は "17:50:59" とみなす
  const cutoff = done.length ? done.map((t) => (t.length === 5 ? `${t}:59` : t)).sort().at(-1) : '';
  return logs.filter((l) => l.date === date && !(cutoff && !((l.time || '') > cutoff)));
}
export function activeChecks(logs, sessions, date) {
  const map = new Map();
  for (const l of activeLogs(logs, sessions, date)) map.set(checkKey(l.exercise, Number(l.set) || 1), l);
  return map;
}
/** 同じ種目・同じセットのチェック済みログをすべて返す（二重に記録された行もまとめて外すため） */
export function checkLogsFor(logs, sessions, date, log) {
  const key = checkKey(log.exercise, Number(log.set) || 1);
  const hits = activeLogs(logs, sessions, date).filter((l) => checkKey(l.exercise, Number(l.set) || 1) === key);
  return hits.length ? hits : [log];
}
export function nextPending(groups, checks) {
  for (const g of groups) for (const it of g.items) for (let s = 1; s <= it.sets; s++) if (!checks.has(checkKey(it.name, s))) return { item: it, set: s };
  return null;
}
export function progress(groups, checks) {
  let total = 0, done = 0;
  for (const g of groups) for (const it of g.items) for (let s = 1; s <= it.sets; s++) { total++; if (checks.has(checkKey(it.name, s))) done++; }
  return { total, done };
}
export const loadText = (it) => `${it.weight === '' ? '自重' : `${it.weight}kg`} × ${it.reps}回${it.sets > 1 ? ` × ${it.sets}セット` : ''}`;
export const loadSpeech = (it) => `${it.weight === '' ? '自重' : `${it.weight}キロ`}、${it.reps}回`;

/* ---------- 体重 ---------- */
/** 日付ごとの正式記録（その日の最初の記録）を日付順に */
export function officialWeights(weights) {
  const byDate = new Map();
  for (const w of weights) {
    if (!w.date || !(Number(w.weight) > 0)) continue;
    if (!byDate.has(w.date)) byDate.set(w.date, { ...w, weight: Number(w.weight), bodyFat: num(w.bodyFat) });
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}
export function weightStats(weights, target) {
  const list = officialWeights(weights);
  if (!list.length) return null;
  const latest = list.at(-1);
  const prev = list.length > 1 ? list.at(-2) : null;
  const from = addDays(latest.date, -6);
  const week = list.filter((w) => w.date >= from);
  const avg7 = week.reduce((s, w) => s + w.weight, 0) / week.length;
  const round = (x) => Math.round(x * 100) / 100;
  return {
    latest,
    prev,
    diff: prev ? round(latest.weight - prev.weight) : null,
    prevIsYesterday: prev ? prev.date === addDays(latest.date, -1) : false,
    avg7: round(avg7),
    avg7Count: week.length,
    toTarget: round(latest.weight - target),
  };
}

/* ---------- データ変更（サーバーと同じ動き。お試しモードと画面の即時反映で使う） ---------- */
export function applyAction(data, action, p) {
  switch (action) {
    case 'addWeight': {
      const i = data.weights.findIndex((w) => w.date === p.date);
      const rec = { date: p.date, weight: Number(p.weight), bodyFat: num(p.bodyFat), source: p.source || 'app', recordedAt: `${dateStr()} ${timeStr()}` };
      if (i >= 0 && !p.overwrite) return { status: 'exists', record: data.weights[i] };
      if (i >= 0) { data.weights[i] = rec; return { status: 'updated', record: rec }; }
      data.weights.push(rec);
      return { status: 'added', record: rec };
    }
    case 'deleteWeight': {
      const i = data.weights.findIndex((w) => w.date === p.date);
      if (i < 0) return { status: 'not_found' };
      data.weights.splice(i, 1);
      return { status: 'deleted' };
    }
    case 'addLog':
      if (!data.logs.some((l) => l.id === p.id)) data.logs.push({ ...p });
      return { status: 'added' };
    case 'deleteLog':
      data.logs = data.logs.filter((l) => l.id !== p.id);
      return { status: 'deleted' };
    case 'completeSession':
      data.sessions.push({ date: p.date, part: p.part, completedAt: p.completedAt, source: p.source || 'app', note: p.note || '' });
      return { status: 'added' };
    case 'undoSession': {
      for (let i = data.sessions.length - 1; i >= 0; i--) {
        if (data.sessions[i].date === p.date && data.sessions[i].part === p.part) { data.sessions.splice(i, 1); return { status: 'deleted' }; }
      }
      return { status: 'not_found' };
    }
    case 'updateMenu': {
      const m = data.menus.find((x) => x.part === p.part && x.name === p.name);
      if (!m) throw new Error('メニューが見つかりません');
      for (const k of ['weight', 'reps', 'sets']) if (k in p) m[k] = num(p[k]);
      if ('note' in p) m.note = p.note || '';
      return { status: 'updated' };
    }
    case 'importCsv': {
      const rows = p.rows || [];
      let add = [];
      if (p.kind === 'menus') { data.menus = rows.map((r) => ({ ...r })); return { status: 'imported', added: rows.length }; }
      if (p.kind === 'weights') { const have = new Set(data.weights.map((w) => w.date)); add = rows.filter((r) => r.date && !have.has(r.date) && have.add(r.date)); data.weights.push(...add); }
      else if (p.kind === 'sessions') { const have = new Set(data.sessions.map((s) => `${s.date}|${s.part}`)); add = rows.filter((r) => { const k = `${r.date}|${r.part}`; return !have.has(k) && have.add(k); }); data.sessions.push(...add); }
      else if (p.kind === 'logs') { const have = new Set(data.logs.map((l) => l.id)); add = rows.filter((r) => r.id && !have.has(r.id) && have.add(r.id)); data.logs.push(...add); }
      else throw new Error('不明な種類');
      return { status: 'imported', added: add.length };
    }
    default:
      throw new Error(`unknown action ${action}`);
  }
}

/* ---------- CSV ---------- */
export function parseCsv(text) {
  const s = text.replace(/^﻿/, '');
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}
export function csvObjects(text) {
  const [head, ...rows] = parseCsv(text);
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] ?? '').trim()])));
}
const esc = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const toCsv = (rows) => rows.map((r) => r.map(esc).join(',')).join('\n') + '\n';

export const CSV_SPECS = {
  weights: {
    file: 'weights.csv', headers: ['date', 'weight_kg', 'body_fat_pct', 'source'],
    toRow: (w) => [w.date, w.weight, w.bodyFat, w.source],
    fromObj: (o) => ({ date: normDate(o.date), weight: num(o.weight_kg), bodyFat: num(o.body_fat_pct), source: o.source || 'csv', recordedAt: '' }),
  },
  menus: {
    file: 'menus.csv', headers: ['part', 'name', 'weight_kg', 'reps', 'sets', 'note', 'sort_order'],
    toRow: (m) => [m.part, m.name, m.weight, m.reps, m.sets, m.note, m.order],
    fromObj: (o) => ({ part: o.part, name: o.name, weight: num(o.weight_kg), reps: num(o.reps), sets: num(o.sets), note: o.note || '', order: num(o.sort_order) }),
  },
  sessions: {
    file: 'sessions.csv', headers: ['date', 'part'],
    toRow: (s) => [s.date, s.part],
    fromObj: (o) => ({ date: normDate(o.date), part: o.part, completedAt: '', source: 'csv', note: '' }),
  },
  logs: {
    file: 'logs.csv', headers: ['date', 'time', 'part', 'exercise', 'weight_kg', 'reps', 'set', 'note', 'source', 'id'],
    toRow: (l) => [l.date, l.time, l.part, l.exercise, l.weight, l.reps, l.set, l.note, l.source, l.id],
    fromObj: (o) => ({ date: normDate(o.date), time: o.time, part: o.part, exercise: o.exercise, weight: num(o.weight_kg), reps: num(o.reps), set: num(o.set), note: o.note || '', source: o.source || 'csv', id: o.id }),
  },
};
export function detectCsvKind(text) {
  const head = (parseCsv(text)[0] || []).map((h) => h.trim()).join(',');
  return Object.keys(CSV_SPECS).find((k) => CSV_SPECS[k].headers.join(',') === head) || null;
}
export function exportCsv(kind, data) {
  const spec = CSV_SPECS[kind];
  let rows = data[kind];
  if (kind === 'weights') rows = officialWeights(rows);
  if (kind === 'menus') rows = [...rows].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  if (kind === 'sessions') rows = [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return toCsv([spec.headers, ...rows.map(spec.toRow)]);
}
export function importRows(kind, text) {
  return csvObjects(text).map(CSV_SPECS[kind].fromObj);
}

/** 初期データ（CSV文字列）からデータ一式を作る */
export function dataFromCsv(csv) {
  return {
    weights: importRows('weights', csv.weights),
    menus: importRows('menus', csv.menus),
    sessions: importRows('sessions', csv.sessions),
    logs: [],
    settings: { rotation: '腕,肩,胸,足,背中', skipWarmupParts: '背中', targetWeight: '70' },
  };
}

export const newId = () => Math.random().toString(36).slice(2, 10);
