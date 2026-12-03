// スプレッドシート（Apps Script）との通信。API URL が未設定なら端末内だけで動く「お試しモード」
import { applyAction, dataFromCsv } from './logic.js';
import { INITIAL_CSV } from './initial-data.js';

const LS = {
  get(key, fallback) { try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* 保存できない環境では無視 */ } },
};
export { LS };

export function loadConfig() { return LS.get('config', { apiUrl: '', token: '' }); }
export function saveConfig(cfg) { LS.set('config', cfg); }

/** Apps Script のウェブアプリを呼ぶ */
class GasApi {
  constructor({ apiUrl, token }) { this.url = apiUrl; this.token = token; this.demo = false; }
  async call(action, payload = {}) {
    // Content-Type を付けない（text/plain）ことで、ブラウザの事前確認(CORS)を避ける
    const res = await fetch(this.url, { method: 'POST', body: JSON.stringify({ token: this.token, action, payload }) });
    let json;
    try { json = await res.json(); } catch { throw new NetworkError(`応答を読めませんでした (${res.status})`); }
    if (!json.ok) throw new ServerError(json.error);
    return json.data;
  }
}

/** お試しモード：同じ処理を端末内のデータで行う */
class DemoApi {
  constructor() { this.demo = true; }
  load() { return LS.get('demoData', null) || dataFromCsv(INITIAL_CSV); }
  async call(action, payload = {}) {
    const data = this.load();
    if (action === 'getAll') return structuredClone(data);
    const result = applyAction(data, action, structuredClone(payload));
    LS.set('demoData', data);
    return result;
  }
  reset() { localStorage.removeItem('demoData'); }
}

export class NetworkError extends Error {}
export class ServerError extends Error {}

export function createApi(cfg = loadConfig()) {
  return cfg.apiUrl ? new GasApi(cfg) : new DemoApi();
}

/**
 * 書き込みの送信待ち行列。電波が悪いときは端末に貯めて、あとで順番に再送する。
 */
export class Outbox {
  constructor(api, onChange) { this.api = api; this.onChange = onChange; this.items = LS.get('outbox', []); this.busy = false; this.errors = []; }
  get size() { return this.items.length; }
  push(action, payload) { this.items.push({ action, payload }); this.save(); this.flush(); }
  save() { LS.set('outbox', this.items); this.onChange?.(); }
  async flush() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.items.length) {
        const it = this.items[0];
        try {
          await this.api.call(it.action, it.payload);
        } catch (e) {
          if (e instanceof ServerError) this.errors.push(`${it.action}: ${e.message}`); // サーバーが断った → 捨てて次へ
          else break; // 通信できない → 後で再送
        }
        this.items.shift();
        this.save();
      }
    } finally {
      this.busy = false;
      this.onChange?.();
    }
    return this.items.length === 0;
  }
}
