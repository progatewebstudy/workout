// 画面の組み立てと操作
import {
  WARMUP, dateStr, timeStr, fmtDate, addDays, normalizeSettings, nextPart, sessionsOn, buildChecklist, checkKey,
  activeChecks, checkLogsFor, nextPending, progress, loadText, loadSpeech, officialWeights, weightStats, applyAction,
  exportCsv, importRows, detectCsvKind, CSV_SPECS, newId,
} from './logic.js';
import { createApi, loadConfig, saveConfig, Outbox, LS } from './api.js';
import { parseCommand, VoiceController, HELP_TEXT } from './voice.js';

/* ============================== 状態 ============================== */
const state = {
  data: LS.get('cache', null), // 最後に読み込んだデータ（すぐ表示するための控え）
  tab: LS.get('tab', 'today'),
  partOverride: null,
  loading: false,
  loadError: '',
  voice: { on: false, status: 'off', heard: '', interim: '', reply: '', log: [] },
  undoStack: [], // 音声で行った操作の取り消し用
  chartDays: 30,
};
let api = createApi();
let outbox = new Outbox(api, () => renderStatus());

const $ = (sel, el = document) => el.querySelector(sel);
const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const settings = () => normalizeSettings(state.data?.settings);

/** エラーを分かりやすい日本語にする */
function errorText(msg) {
  const m = String(msg || '');
  if (m.includes('unauthorized')) return '合言葉トークンが違います（unauthorized）';
  if (/Failed to fetch|Load failed|NetworkError|network/i.test(m)) return 'API URL に接続できません。URL が正しいか、電波があるか確認してください';
  if (m.includes('応答を読めません')) return `API URL が違うようです（${m}）`;
  return m;
}

/** 貼り付けた文字から、API URL と合言葉だけを取り出す（前後の説明文や空白が混ざっても大丈夫にする） */
function cleanConfig(apiUrl, token) {
  const u = String(apiUrl).match(/https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec/);
  const t = String(token).match(/[0-9a-f]{20}/i);
  return { apiUrl: u ? u[0] : String(apiUrl).trim(), token: t ? t[0] : String(token).trim() };
}
const today = () => dateStr();

/* ============================== 読み込み・書き込み ============================== */
let writeSeq = 0; // 画面で書き込み操作をした回数（読み込み中の操作を見分けるため）
let refreshing = false;
// 画面の描き直しが要るかを比べるための中身（時刻など毎回変わる項目は除く）
const dataKey = (d) => (d ? JSON.stringify([d.weights, d.menus, d.logs, d.sessions, d.settings]) : '');

/**
 * シートを読み直す。
 * poll: true は定期的な読み直し（Claudeアプリなど他から書かれた分を拾う）。
 *       体重の取り込みはせず、失敗しても表示は変えず、中身が変わったときだけ描き直す。
 */
async function refresh({ poll = false } = {}) {
  if (refreshing && poll) return;
  refreshing = true;
  const before = dataKey(state.data);
  if (!poll) { state.loading = true; renderStatus(); }
  try {
    // 読み込みの途中でチェックなどを操作すると、古い内容で画面が上書きされてしまう。
    // そのときは読み込み結果を捨てて、送信が済んでから読み直す（最大3回）
    for (let i = 0; i < 3; i++) {
      await outbox.flush(); // 送信待ちを先に送る（送れないときは手元の表示を残す）
      if (outbox.size !== 0 || outbox.busy) break;
      const seq = writeSeq;
      const data = await api.call('getAll', poll ? { skipHealth: true } : {});
      if (seq !== writeSeq || outbox.size !== 0) continue;
      state.data = data;
      LS.set('cache', state.data);
      state.loadError = '';
      healthMessage(data.healthImport, false);
      break;
    }
  } catch (e) {
    if (!poll) state.loadError = e.message || String(e);
  } finally {
    refreshing = false;
    state.loading = false;
    if (!poll || dataKey(state.data) !== before) render();
    else renderStatus();
  }
}

/** 定期的な読み直し。画面が見えていないとき・入力中・お試しモードでは読まない */
const POLL_MS = 15000;
function pollTick() {
  if (document.visibilityState !== 'visible' || api.demo || !state.data) return;
  const a = document.activeElement;
  if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return; // 打ちかけの内容を消さない
  refresh({ poll: true });
}

/** ヘルスコネクトからの取り込み結果を知らせる。announceNone: 新しい記録がないときも知らせる */
function healthMessage(r, announceNone = true) {
  if (!r) return;
  if (r.error) { toast(`体重の取り込みに失敗しました：${r.error}`); return; }
  const a = r.added || [];
  if (a.length === 1) toast(`体重を取り込みました（${fmtDate(a[0].date)} ${a[0].weight}kg）`);
  else if (a.length > 1) toast(`体重を${a.length}日分取り込みました`);
  else if (announceNone) toast('新しい体重の記録はありませんでした');
}

async function importHealth(btn) {
  btn.disabled = true;
  try {
    const r = await api.call('importHealth');
    healthMessage(r);
    if (r.added?.length) await refresh();
  } catch (e) {
    toast(`体重の取り込みに失敗しました：${errorText(e.message || String(e))}`);
  } finally {
    btn.disabled = false;
  }
}

/** 画面にすぐ反映してから、シートへ送る */
function perform(action, payload) {
  writeSeq++;
  const result = applyAction(state.data, action, payload);
  LS.set('cache', state.data);
  outbox.push(action, payload);
  render();
  return result;
}

/* ============================== 今日のトレーニング ============================== */
function todayModel() {
  const st = settings();
  const date = today();
  const done = sessionsOn(state.data.sessions, date);
  const part = state.partOverride || nextPart(state.data.sessions, st.rotation);
  const groups = buildChecklist(state.data.menus, part, st);
  const checks = activeChecks(state.data.logs, state.data.sessions, date);
  return { st, date, done, part, groups, checks, next: nextPending(groups, checks), prog: progress(groups, checks) };
}

function checkSet(item, groupPart, set, source = 'app') {
  const m = todayModel();
  const existing = m.checks.get(checkKey(item.name, set));
  if (existing) return { already: true, log: existing };
  const log = {
    id: newId(), date: m.date, time: timeStr(), part: groupPart, exercise: item.name,
    weight: item.weight, reps: item.reps, set, note: '', source,
  };
  perform('addLog', log);
  return { log };
}
/** チェックを外す。同じセットが二重に記録されていたら、その行もまとめて消す */
function uncheck(log) {
  const date = log.date || today();
  for (const l of checkLogsFor(state.data.logs, state.data.sessions, date, log)) perform('deleteLog', { id: l.id });
}

function completeDay(source = 'app') {
  const m = todayModel();
  const rec = { date: m.date, part: m.part, completedAt: timeStr(), source };
  perform('completeSession', rec);
  state.partOverride = null;
  return rec;
}
function undoComplete(rec) { perform('undoSession', { date: rec.date, part: rec.part }); }

/* ============================== 描画 ============================== */
function render() {
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  const main = $('#main');
  // 設定画面は、データが読めないときでも必ず開けるようにする（直せなくなるのを防ぐ）
  if (!state.data && state.tab !== 'settings') {
    main.innerHTML = `<div class="card center">${state.loadError
      ? `<p class="err">読み込めませんでした：${h(errorText(state.loadError))}</p>
         <p>API URL と合言葉トークンを確認してください。</p>
         <div class="btnrow" style="justify-content:center"><button class="btn primary" data-act="goSettings">設定を開く</button><button class="btn" data-act="refresh">もう一度読み込む</button></div>`
      : '<p>読み込み中…</p>'}</div>`;
    renderStatus();
    return;
  }
  const views = { today: viewToday, weight: viewWeight, menu: viewMenu, history: viewHistory, settings: viewSettings };
  main.innerHTML = (views[state.tab] || viewToday)();
  renderStatus();
}

function renderStatus() {
  const el = $('#status');
  if (!el) return;
  const parts = [];
  if (api.demo) parts.push('<span class="pill warn">お試しモード</span>');
  if (state.loading) parts.push('<span class="pill">同期中…</span>');
  if (outbox.size) parts.push(`<button class="pill warn" data-act="flush">未送信 ${outbox.size}件・再送</button>`);
  if (outbox.errors.length) parts.push(`<button class="pill err" data-act="showErrors">送信エラー ${outbox.errors.length}</button>`);
  if (state.loadError && state.data) parts.push('<span class="pill err">オフライン表示</span>');
  el.innerHTML = parts.join('');
}

function viewToday() {
  const m = todayModel();
  const { st } = m;
  const pct = m.prog.total ? Math.round((m.prog.done / m.prog.total) * 100) : 0;
  const doneBanner = m.done.map((s) => `
    <div class="banner ok">✓ 今日の「${h(s.part)}」は完了しました${s.completedAt ? `（${h(String(s.completedAt).slice(0, 5))}）` : ''}
      <button class="btn small ghost" data-act="undoComplete" data-part="${h(s.part)}">取り消す</button></div>`).join('');
  const partOptions = st.rotation.map((p) => `<option ${p === m.part ? 'selected' : ''}>${h(p)}</option>`).join('');
  const groups = m.groups.map((g) => `
    <section class="group">
      <h2 class="group-title ${g.part === WARMUP ? 'warm' : ''}">${h(g.part)}</h2>
      ${g.items.map((it) => {
        const sets = Array.from({ length: it.sets }, (_, i) => i + 1).map((s) => {
          const on = m.checks.has(checkKey(it.name, s));
          const isNext = m.next && m.next.item.name === it.name && m.next.set === s;
          return `<button class="setbtn ${on ? 'on' : ''} ${isNext ? 'next' : ''}" data-act="toggleSet" data-name="${h(it.name)}" data-part="${h(g.part)}" data-set="${s}" aria-pressed="${on}">
            <span class="box">${on ? '✓' : ''}</span>${it.sets > 1 ? `${s}セット目` : '完了'}</button>`;
        }).join('');
        return `<div class="item"><div class="item-head"><div class="item-name">${h(it.name)}</div><div class="item-load">${h(loadText(it))}</div></div>
          ${it.note ? `<div class="item-note">${h(it.note)}</div>` : ''}<div class="sets">${sets}</div></div>`;
      }).join('')}
    </section>`).join('');

  return `
    ${doneBanner}
    <div class="hero">
      <div class="hero-label">${m.done.length ? '次回の部位' : `${fmtDate(m.date)} 今日の部位`}</div>
      <div class="hero-part">${h(m.part)}</div>
      <label class="hero-change">変更 <select data-act="overridePart">${partOptions}</select></label>
      <div class="progress"><div style="width:${pct}%"></div></div>
      <div class="hero-sub">${m.prog.done} / ${m.prog.total} セット${m.next ? `　次：${h(m.next.item.name)}${m.next.item.sets > 1 ? ` ${m.next.set}セット目` : ''}` : '　すべて完了！'}</div>
    </div>
    ${viewVoice()}
    ${groups}
    <button class="btn primary big" data-act="complete">今日のトレーニング完了（${h(m.part)}）</button>
  `;
}

function viewVoice() {
  const v = state.voice;
  const label = { off: '音声モード開始', listening: '聞いています…（タップで終了）', speaking: '話しています…（タップで終了）', denied: 'マイクが許可されていません', unsupported: 'この端末は音声に未対応' }[v.status] || '音声モード';
  const claudeUrl = settings().claudeProjectUrl;
  // Claude のプロジェクトが設定されていれば、音声モード開始で Claude アプリを開く（アプリ内の音声モードは控えとして残す）
  const mainBtn = claudeUrl && !v.on
    ? `<a class="btn voice-btn off" href="${h(claudeUrl)}" target="_blank" rel="noopener">🎤 音声モード開始（Claude）</a>
       <p class="muted">${/\/chat\//.test(claudeUrl)
         ? 'Claude のチャットが開いたら、入力欄の右の波形ボタンを押して話しかけてください。'
         : 'Claude アプリの「筋トレ記録」が開いたら、「＋」で新しいチャットを始め、入力欄の右の波形ボタンを押して話しかけてください。'}記録はこの画面に数秒で反映されます。</p>
       <button class="btn small ghost" data-act="voiceToggle">このアプリの音声モードを使う</button>`
    : `<button class="btn voice-btn ${v.status}" data-act="voiceToggle">🎤 ${h(label)}</button>`;
  return `
    <div class="voice card ${v.on ? 'active' : ''}">
      ${mainBtn}
      ${v.on || v.log.length ? `
        <div class="voice-heard">${v.interim ? `<span class="muted">${h(v.interim)}</span>` : v.heard ? `「${h(v.heard)}」` : '<span class="muted">話しかけてください</span>'}</div>
        ${v.reply ? `<div class="voice-reply">${h(v.reply)}</div>` : ''}
        ${v.on ? `<div class="voice-awake ${v.awake ? 'ok' : ''}">${v.awake ? '☀️ 音声モード中は画面を消さずにつけたままにします' : '⚠️ この端末では画面を自動でつけたままにできません。画面が消えると聞き取りが止まるので、消灯までの時間を長くしてください'}</div>` : ''}
        ${state.undoStack.length ? '<button class="btn small ghost" data-act="voiceUndo">↶ 直前の音声操作を取り消す</button>' : ''}` : ''}
      <form class="cmd" data-act="cmdForm"><input name="cmd" placeholder="文字でも入力できます（例：次は何）" autocomplete="off"><button class="btn small">送る</button></form>
    </div>`;
}

function viewWeight() {
  const st = settings();
  const s = weightStats(state.data.weights, st.targetWeight);
  const list = officialWeights(state.data.weights);
  const sign = (x) => (x > 0 ? `+${x}` : `${x}`);
  const todayRec = list.find((w) => w.date === today());
  const stats = s ? `
    <div class="stats">
      <div class="stat"><div class="k">最新 ${fmtDate(s.latest.date)}</div><div class="v">${s.latest.weight}<small>kg</small></div>${s.latest.bodyFat !== '' ? `<div class="s">体脂肪 ${s.latest.bodyFat}%</div>` : ''}</div>
      <div class="stat"><div class="k">${s.prevIsYesterday ? '前日比' : '前回比'}</div><div class="v ${s.diff > 0 ? 'up' : s.diff < 0 ? 'down' : ''}">${s.diff === null ? '—' : sign(s.diff)}<small>kg</small></div></div>
      <div class="stat"><div class="k">直近7日平均</div><div class="v">${s.avg7}<small>kg</small></div><div class="s">${s.avg7Count}日分</div></div>
      <div class="stat"><div class="k">目標${st.targetWeight}kgまで</div><div class="v">${s.toTarget > 0 ? `あと${s.toTarget}` : '達成'}<small>${s.toTarget > 0 ? 'kg' : ''}</small></div></div>
    </div>` : '<p class="muted">まだ記録がありません</p>';
  return `
    <div class="card">
      <h2>体重を記録</h2>
      ${api.demo ? '' : `<p class="muted">体重計の記録は、スマホの「Health Data Export」で「Export now」を押したあと、アプリを開くと自動で取り込みます。</p>
      <button class="btn small" data-act="importHealth">⬇ ヘルスコネクトから取り込む</button>`}
      ${todayRec ?`<p class="muted">今日は記録済み（${todayRec.weight}kg）。同じ日の正式記録は最初の1回です。</p>` : ''}
      <form class="weight-form" data-act="weightForm">
        <label>日付<input type="date" name="date" value="${today()}" required></label>
        <label>体重(kg)<input type="number" name="weight" step="0.01" min="30" max="200" inputmode="decimal" required></label>
        <label>体脂肪率(%)<input type="number" name="bodyFat" step="0.1" min="3" max="60" inputmode="decimal" placeholder="空欄可"></label>
        <button class="btn primary">記録する</button>
      </form>
    </div>
    ${stats}
    <div class="card">
      <div class="row-between"><h2>推移</h2>
        <div class="seg">${[30, 90, 365].map((d) => `<button class="${state.chartDays === d ? 'on' : ''}" data-act="chartDays" data-days="${d}">${d === 365 ? '1年' : `${d}日`}</button>`).join('')}</div></div>
      ${chartSvg(list.filter((w) => w.date > addDays(today(), -state.chartDays)), st.targetWeight)}
    </div>
    <div class="card"><h2>一覧</h2>
      <table class="tbl"><thead><tr><th>日付</th><th>体重</th><th>体脂肪</th><th>記録元</th></tr></thead>
      <tbody>${[...list].reverse().slice(0, 120).map((w) => `<tr><td>${fmtDate(w.date)}</td><td>${w.weight}</td><td>${w.bodyFat === '' ? '' : w.bodyFat}</td><td class="muted">${h(w.source)}</td></tr>`).join('')}</tbody></table>
    </div>`;
}

function chartSvg(list, target) {
  if (list.length < 2) return '<p class="muted">表示できる記録が足りません</p>';
  const W = 600, H = 240, L = 44, R = 12, T = 14, B = 28;
  const ys = list.map((w) => w.weight).concat(target);
  const lo = Math.floor(Math.min(...ys) - 0.5), hi = Math.ceil(Math.max(...ys) + 0.5);
  const t0 = new Date(list[0].date).getTime(), t1 = new Date(list.at(-1).date).getTime();
  const x = (d) => L + ((new Date(d).getTime() - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const pts = list.map((w) => `${x(w.date).toFixed(1)},${y(w.weight).toFixed(1)}`).join(' ');
  const step = hi - lo > 8 ? 2 : 1;
  const grid = [];
  for (let v = lo; v <= hi; v += step) grid.push(`<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" class="axis" text-anchor="end">${v}</text>`);
  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="体重の推移">
    ${grid.join('')}
    <line x1="${L}" x2="${W - R}" y1="${y(target)}" y2="${y(target)}" class="target"/><text x="${W - R}" y="${y(target) - 5}" class="axis" text-anchor="end">目標 ${target}kg</text>
    <polyline points="${pts}" class="line"/>
    ${list.map((w) => `<circle cx="${x(w.date)}" cy="${y(w.weight)}" r="3" class="dot"><title>${fmtDate(w.date)} ${w.weight}kg</title></circle>`).join('')}
    <text x="${L}" y="${H - 8}" class="axis">${fmtDate(list[0].date)}</text><text x="${W - R}" y="${H - 8}" class="axis" text-anchor="end">${fmtDate(list.at(-1).date)}</text>
  </svg>`;
}

function viewMenu() {
  const st = settings();
  const parts = [WARMUP, ...st.rotation];
  const menus = [...state.data.menus].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  return `<p class="muted pad">数字を変えると自動で保存され、次回からその数値で表示されます。重さが空欄なら自重です。</p>` + parts.map((p) => `
    <section class="group"><h2 class="group-title ${p === WARMUP ? 'warm' : ''}">${h(p)}</h2>
      ${menus.filter((m) => m.part === p).map((m) => `
        <div class="item menu-edit" data-part="${h(m.part)}" data-name="${h(m.name)}">
          <div class="item-name">${h(m.name)}</div>
          <div class="menu-fields">
            <label>重さkg<input type="number" step="0.5" min="0" inputmode="decimal" data-field="weight" value="${m.weight === '' ? '' : m.weight}" placeholder="自重"></label>
            <label>回数<input type="number" min="1" inputmode="numeric" data-field="reps" value="${m.reps}"></label>
            <label>セット<input type="number" min="1" max="10" inputmode="numeric" data-field="sets" value="${m.sets}"></label>
          </div>
          <label class="note">メモ<input data-field="note" value="${h(m.note)}"></label>
        </div>`).join('')}
    </section>`).join('');
}

function viewHistory() {
  const sessions = [...state.data.sessions].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const byDate = new Map();
  for (const l of [...state.data.logs].sort((a, b) => (a.date + a.time < b.date + b.time ? 1 : -1))) {
    if (!byDate.has(l.date)) byDate.set(l.date, []);
    byDate.get(l.date).push(l);
  }
  const logHtml = [...byDate.entries()].slice(0, 30).map(([d, ls]) => `
    <details class="logday"><summary>${fmtDate(d)}　${ls.length}セット</summary>
      <table class="tbl"><tbody>${ls.reverse().map((l) => `<tr><td>${h(String(l.time || '').slice(0, 5))}</td><td>${h(l.exercise)}</td><td>${l.weight === '' ? '自重' : `${l.weight}kg`}×${h(l.reps)}</td><td>${h(l.set)}set</td></tr>`).join('')}</tbody></table>
    </details>`).join('');
  return `
    <div class="card"><h2>実施した日</h2>
      <table class="tbl"><thead><tr><th>日付</th><th>部位</th><th>記録元</th></tr></thead>
      <tbody>${sessions.map((s) => `<tr><td>${fmtDate(s.date)}</td><td><b>${h(s.part)}</b></td><td class="muted">${h(s.source || '')}</td></tr>`).join('')}</tbody></table>
    </div>
    <div class="card"><h2>セットの記録</h2>${logHtml || '<p class="muted">まだありません</p>'}</div>
    <div class="card"><h2>CSV</h2>
      <p class="muted">書き出し（仕様書と同じ列の形式）</p>
      <div class="btnrow">${Object.keys(CSV_SPECS).map((k) => `<button class="btn small" data-act="export" data-kind="${k}">${CSV_SPECS[k].file}</button>`).join('')}</div>
      <p class="muted">取り込み（列の見出しで種類を自動判定。体重・履歴は無い日付だけ追加、メニューは置き換え）</p>
      <input type="file" accept=".csv,text/csv" multiple data-act="import">
    </div>`;
}

function viewSettings() {
  const cfg = loadConfig();
  const st = settings();
  return `
    ${state.loadError ? `<div class="banner" style="background:var(--warn-soft);color:var(--warn)">読み込めませんでした：${h(errorText(state.loadError))}</div>` : ''}
    ${state.data && !api.demo && !state.loadError ? '<div class="banner ok">✓ スプレッドシートとつながっています</div>' : ''}
    <div class="card"><h2>スプレッドシートとの接続</h2>
      <form data-act="configForm" class="stack">
        <label>API URL（Apps Script のウェブアプリURL）<input name="apiUrl" value="${h(cfg.apiUrl)}" placeholder="https://script.google.com/macros/s/…/exec" inputmode="url"></label>
        <label>合言葉トークン<input name="token" value="${h(cfg.token)}" autocomplete="off"></label>
        <button class="btn primary">保存して読み込む</button>
      </form>
      <p class="muted">空欄のまま保存すると「お試しモード」（この端末だけに保存）になります。</p>
      ${api.demo ? '<button class="btn small ghost" data-act="demoReset">お試しデータを初期状態に戻す</button>' : ''}
    </div>
    <div class="card"><h2>シートの「設定」の内容</h2>
      <p>ローテーション：${st.rotation.map(h).join(' → ')}</p>
      <p>ウォームアップなし：${st.skipWarmupParts.map(h).join('、') || 'なし'}</p>
      <p>目標体重：${st.targetWeight}kg</p>
      <p>音声モードで開く Claude：${st.claudeProjectUrl ? '設定済み' : '未設定（このアプリの音声モードを使います）'}</p>
      <p class="muted">変更はスプレッドシートの「設定」シートで行い、ここで「再読み込み」してください。</p>
      <button class="btn small" data-act="refresh">再読み込み</button>
    </div>`;
}

/* ============================== 操作 ============================== */
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2600);
}

document.addEventListener('click', (e) => {
  const tabBtn = e.target.closest('.tabbar button');
  if (tabBtn) { state.tab = tabBtn.dataset.tab; LS.set('tab', state.tab); render(); window.scrollTo(0, 0); return; }
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'FORM' || el.tagName === 'SELECT' || el.tagName === 'INPUT') return;
  const act = el.dataset.act;
  if (act === 'toggleSet') {
    const m = todayModel();
    const set = Number(el.dataset.set);
    const log = m.checks.get(checkKey(el.dataset.name, set));
    if (log) uncheck(log);
    else {
      const item = m.groups.flatMap((g) => g.items).find((i) => i.name === el.dataset.name);
      checkSet(item, el.dataset.part, set);
    }
  } else if (act === 'complete') {
    const m = todayModel();
    if (m.prog.done < m.prog.total && !confirm(`まだ ${m.prog.total - m.prog.done} セット残っています。完了にしますか？`)) return;
    completeDay();
    toast('お疲れさまでした！記録しました');
  } else if (act === 'undoComplete') {
    undoComplete({ date: today(), part: el.dataset.part });
    toast('完了を取り消しました');
  } else if (act === 'voiceToggle') voiceToggle();
  else if (act === 'voiceUndo') voiceUndo();
  else if (act === 'chartDays') { state.chartDays = Number(el.dataset.days); render(); }
  else if (act === 'export') {
    const kind = el.dataset.kind;
    const blob = new Blob(['﻿' + exportCsv(kind, state.data)], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = CSV_SPECS[kind].file;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } else if (act === 'flush') outbox.flush().then(() => render());
  else if (act === 'showErrors') { alert(outbox.errors.join('\n')); outbox.errors = []; renderStatus(); }
  else if (act === 'refresh') refresh();
  else if (act === 'importHealth') importHealth(el);
  else if (act === 'goSettings') { state.tab = 'settings'; LS.set('tab', state.tab); render(); }
  else if (act === 'demoReset') { if (confirm('お試しデータを初期状態に戻しますか？')) { api.reset(); refresh(); } }
});

document.addEventListener('change', async (e) => {
  const el = e.target;
  if (el.dataset.act === 'overridePart') { state.partOverride = el.value; render(); return; }
  if (el.dataset.field) {
    const row = el.closest('.menu-edit');
    perform('updateMenu', { part: row.dataset.part, name: row.dataset.name, [el.dataset.field]: el.value });
    toast('保存しました');
    return;
  }
  if (el.dataset.act === 'import') {
    let msg = [];
    for (const f of el.files) {
      const text = await f.text();
      const kind = detectCsvKind(text);
      if (!kind) { msg.push(`${f.name}：列の見出しが合いません`); continue; }
      if (kind === 'menus' && !confirm('メニューを CSV の内容で置き換えます。よろしいですか？')) continue;
      const r = perform('importCsv', { kind, rows: importRows(kind, text) });
      msg.push(`${f.name}：${r.added}件追加`);
    }
    alert(msg.join('\n'));
  }
});

document.addEventListener('submit', (e) => {
  const f = e.target;
  e.preventDefault();
  const fd = Object.fromEntries(new FormData(f));
  if (f.dataset.act === 'weightForm') {
    const r = recordWeight(fd.date, Number(fd.weight), fd.bodyFat === '' ? '' : Number(fd.bodyFat), 'app', true);
    toast(r);
  } else if (f.dataset.act === 'cmdForm') {
    if (fd.cmd.trim()) handleSpeech([fd.cmd.trim()], false);
  } else if (f.dataset.act === 'configForm') {
    saveConfig(cleanConfig(fd.apiUrl, fd.token));
    api = createApi();
    outbox = new Outbox(api, () => renderStatus());
    state.data = null;
    LS.set('cache', null);
    render();
    refresh();
  }
});

function recordWeight(date, weight, bodyFat, source, askOverwrite) {
  const exists = state.data.weights.some((w) => w.date === date);
  if (exists) {
    if (!askOverwrite || !confirm(`${fmtDate(date)} は記録済みです。上書きしますか？（正式記録はその日の最初の測定です）`)) return 'その日は記録済みのため、記録しませんでした';
    perform('addWeight', { date, weight, bodyFat, source, overwrite: true });
    return '上書きしました';
  }
  perform('addWeight', { date, weight, bodyFat, source });
  return '記録しました';
}

/* ============================== 音声 ============================== */
const voice = new VoiceController({
  onResult: (alts) => handleSpeech(alts, true),
  onInterim: (t) => { state.voice.interim = t; updateVoiceBox(); },
  onState: (s) => {
    state.voice.status = s;
    if (s === 'denied' || s === 'unsupported') state.voice.on = false;
    if (!state.voice.on) releaseWakeLock();
    updateVoiceBox();
  },
});

/* ---------- 音声モード中は画面を消さない（Screen Wake Lock） ---------- */
// 画面が消えるとブラウザが聞き取りを止めてしまうため。対応していない端末では何もしない。
let wakeLock = null;
async function requestWakeLock() {
  if (!('wakeLock' in navigator) || wakeLock || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    state.voice.awake = true;
    // アプリを切り替えるなどで外れたら印を消す（戻ってきたら visibilitychange で取り直す）
    wakeLock.addEventListener('release', () => { wakeLock = null; state.voice.awake = false; updateVoiceBox(); });
  } catch {
    state.voice.awake = false; // 電池残量が少ないときなどは断られることがある
  }
  updateVoiceBox();
}
function releaseWakeLock() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
  state.voice.awake = false;
}

function updateVoiceBox() {
  const box = $('.voice');
  if (box && state.tab === 'today') box.outerHTML = viewVoice();
}

function voiceToggle() {
  if (state.voice.on) { state.voice.on = false; voice.stop(); updateVoiceBox(); return; }
  if (!VoiceController.supported) { toast('このブラウザは音声認識に未対応です（Chrome をお使いください）'); return; }
  state.voice.on = true;
  state.tab = 'today';
  render();
  voice.start();
  requestWakeLock();
  say('音声モードを開始します。');
}

function say(text) {
  state.voice.reply = text;
  state.voice.log.push({ who: 'app', text });
  updateVoiceBox();
  if (state.voice.on) return voice.speak(text);
  return Promise.resolve();
}

/** 話した文（候補が複数あれば順に試す）を処理する */
function handleSpeech(alts, spoken) {
  const m = todayModel();
  let cmd = null, heard = alts[0];
  for (const a of alts) {
    const c = parseCommand(a, m);
    if (c.intent !== 'unknown' && c.intent !== 'empty') { cmd = c; heard = a; break; }
  }
  cmd ||= parseCommand(alts[0], m);
  state.voice.heard = heard;
  state.voice.interim = '';
  state.voice.log.push({ who: 'me', text: heard });
  const reply = runCommand(cmd, spoken ? 'voice' : 'app');
  render();
  say(reply);
}

function describeNext(m) {
  if (!m.next) return `今日の${m.part}のメニューはすべて終わりました。「今日の分終わった」で完了にできます。`;
  const it = m.next.item;
  return `次は${it.name}${it.sets > 1 ? `の${m.next.set}セット目` : ''}、${loadSpeech(it)}です。`;
}

function runCommand(cmd, source) {
  const m = todayModel();
  switch (cmd.intent) {
    case 'checkSet': {
      const it = cmd.item;
      let set = cmd.set;
      if (!set) {
        for (let s = 1; s <= it.sets; s++) if (!m.checks.has(checkKey(it.name, s))) { set = s; break; }
        if (!set) return `${it.name}はもう全部記録済みです。`;
      }
      if (set > it.sets) return `${it.name}は${it.sets}セットまでです。`;
      const r = checkSet(it, cmd.part, set, source);
      if (r.already) return `${it.name}${it.sets > 1 ? `の${set}セット目` : ''}はもう記録済みです。`;
      state.undoStack.push({ type: 'log', log: r.log });
      return `${it.name}${it.sets > 1 ? ` ${set}セット目` : ''}、記録しました。${describeNext(todayModel())}`;
    }
    case 'exerciseInfo':
      return `${cmd.item.name}は${loadSpeech(cmd.item)}、${cmd.item.sets}セットです。終わったら「${cmd.item.name}終わった」と言ってください。`;
    case 'next': return describeNext(m);
    case 'remaining': return `${m.prog.total} セット中 ${m.prog.done} セット終わりました。残り ${m.prog.total - m.prog.done} セットです。`;
    case 'today': {
      // 短く：部位、種目数と合計セット数、最初の種目だけ
      const items = m.groups.flatMap((g) => g.items);
      if (!items.length) return `今日は${m.part}の日です。メニューが登録されていません。`;
      const sets = items.reduce((n, it) => n + (Number(it.sets) || 1), 0);
      return `今日は${m.part}の日です。${items.length}種目、合計${sets}セットです。最初は${items[0].name}、${loadSpeech(items[0])}です。`;
    }
    case 'menuAll': {
      const parts = m.groups.map((g) => `${g.part}は、${g.items.map((it) => `${it.name} ${loadSpeech(it)}${it.sets > 1 ? `、${it.sets}セット` : ''}`).join('。')}`);
      return `今日の${m.part}のメニューです。${parts.join('。')}。`;
    }
    case 'completeDay': {
      const rec = completeDay(source);
      state.undoStack.push({ type: 'session', rec });
      return `お疲れさまでした。今日の${rec.part}を完了として記録しました。次回は${nextPart(state.data.sessions, settings().rotation)}です。`;
    }
    case 'weight': {
      if (!(cmd.weight > 20 && cmd.weight < 300)) return `体重の数字がうまく聞き取れませんでした。`;
      const date = today();
      if (state.data.weights.some((w) => w.date === date)) return `今日の体重はもう記録されています。正式記録はその日の最初の測定なので、上書きしませんでした。`;
      perform('addWeight', { date, weight: cmd.weight, bodyFat: cmd.bodyFat, source });
      state.undoStack.push({ type: 'weight', date });
      return `体重${cmd.weight}キロ${cmd.bodyFat !== '' ? `、体脂肪${cmd.bodyFat}パーセント` : ''}で記録しました。`;
    }
    case 'weightMissing': return '体重の数字が聞き取れませんでした。「体重76.1キロ」のように言ってください。';
    case 'undo': return voiceUndo(true);
    case 'uncheckItem': {
      // 指定した種目のチェックを外す。セット番号がなければ、チェック済みの一番後ろのセット
      const it = cmd.item;
      const label = (s) => `${it.name}${it.sets > 1 ? `の${s}セット目` : ''}`;
      let set = cmd.set;
      if (!set) {
        for (let s = it.sets; s >= 1; s--) if (m.checks.has(checkKey(it.name, s))) { set = s; break; }
        if (!set) return `${it.name}はまだ記録されていません。`;
      }
      const log = m.checks.get(checkKey(it.name, set));
      if (!log) return `${label(set)}はまだ記録されていません。`;
      uncheck(log);
      state.undoStack = state.undoStack.filter((u) => !(u.type === 'log' && u.log.exercise === it.name && Number(u.log.set) === set));
      return `${label(set)}の記録を取り消しました。`;
    }
    case 'help': return HELP_TEXT;
    case 'stopVoice':
      setTimeout(() => { state.voice.on = false; voice.stop(); updateVoiceBox(); }, 1800);
      return '音声モードを終了します。';
    case 'empty': return '';
    default:
      // ★ 将来 AI と会話する機能を足すときは、ここで cmd.text を AI に送って返事を読み上げる
      return 'すみません、分かりませんでした。「何ができる？」と聞くと使い方を説明します。';
  }
}

function voiceUndo(fromVoice = false) {
  const last = state.undoStack.pop();
  let msg = '取り消せる操作がありません。';
  if (last?.type === 'log') { uncheck(last.log); msg = `${last.log.exercise}の記録を取り消しました。`; }
  else if (last?.type === 'session') { undoComplete(last.rec); msg = `今日の${last.rec.part}の完了を取り消しました。`; }
  else if (last?.type === 'weight') { perform('deleteWeight', { date: last.date }); msg = '今日の体重の記録を取り消しました。'; }
  if (!fromVoice) { render(); say(msg); }
  return msg;
}

/* ============================== 起動 ============================== */
window.addEventListener('online', () => outbox.flush());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (state.voice.on) requestWakeLock(); // 画面に戻ってきたら、画面オン維持を取り直す
  refresh();
});
setInterval(() => { if (outbox.size) outbox.flush(); }, 30000);
setInterval(pollTick, POLL_MS); // Claudeアプリなどがシートに書いた分を、数秒〜十数秒で画面に反映する

render();
refresh();

// 開発・将来のAI機能用に、現在のデータを要約して取り出せるようにしておく
window.workoutApp = { state, todayModel, runCommand, refresh, parseCommand: (t) => parseCommand(t, todayModel()) };
