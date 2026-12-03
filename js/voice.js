// 音声モード：①話した文を「意図」に変換する部分（parseCommand）と、
//              ②聞き取り・読み上げをする部分（VoiceController）に分けている。
// 将来AIと会話する機能を足すときは、parseCommand が unknown を返した文を AI に回せばよい。

import { checkKey } from './logic.js';

const KANJI = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

export function normalizeSpeech(text) {
  let s = String(text).normalize('NFKC').replace(/\s+/g, '');
  s = s.replace(/kg|キログラム|きろ/gi, 'キロ').replace(/%|ぱーせんと/g, 'パーセント');
  s = s.replace(/(\d)点(\d)/g, '$1.$2');
  s = s.replace(/([一二三四五六七八九十])(セット|せっと)/g, (_, k, w) => `${KANJI[k]}${w}`);
  s = s.replace(/せっと/g, 'セット');
  return s;
}

/** 種目名の比較用：記号・空白・括弧を取り除く */
export const normName = (name) => String(name).normalize('NFKC').replace(/[\s・()（）]/g, '');

/** 2つの文字列で共通する最長の連続部分の長さ */
function longestCommon(a, b) {
  let best = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0;
      if (prev[j] > best) best = prev[j];
      diag = tmp;
    }
  }
  return best;
}

/** 今日のチェックリストから、話した文に一番近い種目を探す */
// preferChecked: 取り消しのときは、チェック済みのセットがある種目を優先する
export function matchExercise(s, groups, checks, { preferChecked = false } = {}) {
  const cands = [];
  let order = 0;
  for (const g of groups) {
    for (const it of g.items) {
      const n = normName(it.name);
      const score = longestCommon(s, n);
      let pending = false, checked = false;
      for (let k = 1; k <= it.sets; k++) { if (checks.has(checkKey(it.name, k))) checked = true; else pending = true; }
      cands.push({ it, group: g, score, ratio: score / n.length, pending, checked, order: order++ });
    }
  }
  const ok = cands.filter((c) => c.score >= Math.min(3, normName(c.it.name).length));
  const pref = (c) => Number(preferChecked ? c.checked : c.pending);
  ok.sort((a, b) => b.score - a.score || pref(b) - pref(a) || b.ratio - a.ratio || a.order - b.order);
  return ok[0] || null;
}

/** 文からセット番号を取り出す（種目名に「1セット目」が入っている種目は 1） */
function setFrom(s, it) {
  if (/セット目/.test(it.name)) return 1;
  const sm = s.match(/(\d+)セット/);
  return sm ? Number(sm[1]) : null;
}

const DONE = /終わ|おわ|完了|かんりょう|済|すみ|やった|できた|オッケー|OK|チェック/i;
const UNDO = /取り?消|とりけし|間違|まちが|元に戻|もとにもど|外し|外す|外して|はずし|はずす/;
// 種目名を探す前に取り除く言葉（取り消しの言葉そのものや「さっきの」など）
const UNDO_WORDS = /取り?消し?て?|取り?消す|とりけし(て)?|間違え?た?|まちがえ?た?|元に戻し?て?|もとにもどし?て?|外し?て?|外す|はずし?て?|はずす|のチェック|チェック|さっきの|直前の|ください|して|を|の記録/g;

/**
 * 話した文 → 意図
 * ctx: { groups, checks }（今日のチェックリストとチェック状態）
 */
export function parseCommand(raw, ctx) {
  const s = normalizeSpeech(raw);
  if (!s) return { intent: 'empty' };

  if (/音声(モード)?(を)?(終了|止め|とめ|オフ)|おしまい|ストップ/.test(s)) return { intent: 'stopVoice' };
  if (/何ができ|なにができ|使い方|ヘルプ/.test(s)) return { intent: 'help' };
  if (UNDO.test(s)) {
    // 「ダンベルカール取り消し」「腹筋2セット目外して」のように種目名があれば、その種目のチェックを外す
    const rest = s.replace(UNDO_WORDS, '');
    const m = ctx?.groups ? matchExercise(rest, ctx.groups, ctx.checks || new Map(), { preferChecked: true }) : null;
    if (m) return { intent: 'uncheckItem', item: m.it, part: m.group.part, set: setFrom(rest, m.it) };
    return { intent: 'undo' };
  }

  if (/体重|たいじゅう|体脂肪|たいしぼう/.test(s)) {
    const w = s.match(/(?:体重|たいじゅう)(?:は|が)?(\d+(?:\.\d+)?)/) || s.match(/(\d+(?:\.\d+)?)キロ/);
    const f = s.match(/(?:体脂肪率?|たいしぼう(?:りつ)?)(?:は|が)?(\d+(?:\.\d+)?)/) || s.match(/(\d+(?:\.\d+)?)パーセント/);
    if (w) return { intent: 'weight', weight: Number(w[1]), bodyFat: f ? Number(f[1]) : '' };
    return { intent: 'weightMissing' };
  }

  // 「メニュー全部教えて」は「今日のメニュー」より先に見る
  if (/(メニュー|めにゅー).*(全部|ぜんぶ|全体|ぜんたい|すべて|全て)|(全部|ぜんぶ|全体|ぜんたい|すべて|全て)の?(メニュー|めにゅー)/.test(s)) return { intent: 'menuAll' };
  if (/何の日|なんの日|なんのひ|今日のメニュー|きょうのメニュー|今日は何|今日はなに|今日何/.test(s)) return { intent: 'today' };
  if (/(次|つぎ)/.test(s) && !DONE.test(s)) return { intent: 'next' };
  if (/残り|のこり|あと(何|なん)/.test(s)) return { intent: 'remaining' };

  const m = ctx?.groups ? matchExercise(s, ctx.groups, ctx.checks || new Map()) : null;
  if (m) {
    const it = m.it;
    const set = setFrom(s, it);
    if (DONE.test(s) || set) return { intent: 'checkSet', item: it, part: m.group.part, set };
    return { intent: 'exerciseInfo', item: it };
  }

  if (/(今日|きょう|全部|ぜんぶ|本日|トレーニング).*(終わ|おわ|完了|かんりょう|終了)/.test(s)) return { intent: 'completeDay' };

  return { intent: 'unknown', text: s };
}

/** 読み上げ用に読み方を直す（画面の文字はそのまま） */
const READINGS = [[/自重/g, 'じじゅう']];
export function speechText(text) {
  return READINGS.reduce((t, [re, to]) => t.replace(re, to), String(text));
}

export const HELP_TEXT =
  '「ダンベルカール1セット目終わった」「次は何」「今日は何の日」「メニュー全部教えて」「残りは」「体重76.1キロ、体脂肪22.8パーセント」「今日の分終わった」「取り消し」「ダンベルカール取り消し」「音声モード終了」と話しかけてください。';

/** 聞き取りと読み上げ。読み上げ中は聞き取りを止めて、自分の声を拾わないようにする */
export class VoiceController {
  constructor({ onResult, onInterim, onState }) {
    this.onResult = onResult;
    this.onInterim = onInterim;
    this.onState = onState;
    this.active = false;
    this.speaking = false;
    this.rec = null;
  }
  static get supported() { return !!(window.SpeechRecognition || window.webkitSpeechRecognition); }

  start() {
    if (!VoiceController.supported) { this.onState('unsupported'); return; }
    this.active = true;
    this.listen();
  }
  stop() {
    this.active = false;
    try { this.rec?.abort(); } catch { /* 無視 */ }
    this.rec = null;
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    this.speaking = false;
    this.onState('off');
  }
  listen() {
    if (!this.active || this.speaking || this.rec) return;
    const R = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new R();
    rec.lang = 'ja-JP';
    rec.interimResults = true;
    rec.continuous = false; // 1文ずつ区切る方がスマホで安定する。終わったら自動で再開
    rec.maxAlternatives = 3;
    rec.onresult = (e) => {
      const r = e.results[e.results.length - 1];
      if (r.isFinal) {
        const alts = Array.from(r).map((a) => a.transcript);
        this.onResult(alts);
      } else this.onInterim?.(r[0].transcript);
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { this.active = false; this.onState('denied'); }
    };
    rec.onend = () => {
      this.rec = null;
      if (this.active && !this.speaking) setTimeout(() => this.listen(), 250);
    };
    try {
      rec.start();
      this.rec = rec;
      this.onState('listening');
    } catch {
      setTimeout(() => this.listen(), 600);
    }
  }
  speak(text) {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window) || !text) { resolve(); return; }
      this.speaking = true;
      try { this.rec?.abort(); } catch { /* 無視 */ }
      this.rec = null;
      this.onState('speaking');
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        this.speaking = false;
        resolve();
        if (this.active) setTimeout(() => this.listen(), 300);
        else this.onState('off');
      };
      const u = new SpeechSynthesisUtterance(speechText(text));
      u.lang = 'ja-JP';
      u.rate = 1.1;
      u.onend = done;
      u.onerror = done;
      speechSynthesis.cancel();
      speechSynthesis.speak(u);
      setTimeout(done, 2500 + text.length * 220); // 読み上げ終了の合図が来ない端末への保険
    });
  }
}
