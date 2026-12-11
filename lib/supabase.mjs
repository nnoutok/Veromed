import { AppError } from './validation.mjs';
const fields = 'id,name,phone,status,notes,appointment_local,source,created_at,created_day,updated_at,version,telegram_state,telegram_updated_at,telegram_attempts';

export function createStore(env, transport = fetch) {
  const base = env.SUPABASE_URL, secret = env.SUPABASE_SECRET_KEY;
  if (!base || !secret) throw new Error('Configure SUPABASE_URL and SUPABASE_SECRET_KEY.');
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !['','/'].includes(url.pathname)) throw new Error('SUPABASE_URL must be an HTTPS origin.');
  async function request(route, { method = 'GET', body, prefer = '' } = {}) {
    let response;
    try {
      response = await transport(url.origin + '/rest/v1/' + route, {
        method, headers: { apikey: secret, ...(secret.startsWith('sb_secret_') ? {} : { Authorization: 'Bearer ' + secret }), 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000),
      });
    } catch { throw new AppError(503, 'База заявок тимчасово недоступна. Спробуйте ще раз.'); }
    if (!response.ok) throw new AppError(503, 'Не вдалося звернутися до бази заявок. Перевірте підключення Supabase.');
    const data = response.status === 204 ? null : await response.json();
    return { data, count: Number(response.headers.get('content-range')?.split('/')[1] || 0) };
  }
  const route = params => 'crm_leads?' + new URLSearchParams(params);
  return {
    async list({ from, to, status = '', q = '', offset = 0, limit = 50 }) {
      const params = new URLSearchParams({ select: fields, created_day: 'gte.' + from, order: 'created_at.desc,id.desc', limit: String(limit), offset: String(offset) });
      params.append('created_day', 'lte.' + to);
      if (status) params.set('status', 'eq.' + status);
      if (q) params.set('search_text', 'ilike.*' + q.replace(/[\\%_*]/g, '\\$&') + '*');
      const result = await request('crm_leads?' + params, { prefer: 'count=exact' });
      return { leads: result.data, total: result.count };
    },
    async get(id) { return (await request(route({ select: fields, id: 'eq.' + id }))).data[0] || null; },
    async insert(lead) {
      const result = await request('crm_leads?on_conflict=id&select=' + fields, { method: 'POST', body: lead, prefer: 'resolution=ignore-duplicates,return=representation' });
      const saved = result.data[0] || await this.get(lead.id);
      if (!saved || saved.name !== lead.name || saved.phone !== lead.phone) throw new AppError(409, 'Ця заявка вже існує з іншими даними. Оновіть сторінку.');
      return saved;
    },
    async update(id, input) {
      const { version, ...patch } = input;
      const result = await request(route({ id: 'eq.' + id, version: 'eq.' + version, select: fields }), { method: 'PATCH', body: { ...patch, version: version + 1, updated_at: new Date().toISOString() }, prefer: 'return=representation' });
      if (!result.data[0]) throw new AppError(409, 'Заявку вже змінив інший адміністратор. Оновіть її перед редагуванням.');
      return result.data[0];
    },
    async stats({ from, to }) { return (await request('rpc/crm_daily_stats', { method: 'POST', body: { p_from: from, p_to: to } })).data; },
    async claimTelegram(id, retry = false) { return (await request('rpc/crm_claim_telegram', { method: 'POST', body: { p_id: id, p_retry: retry } })).data[0] || null; },
    async setTelegram(id, state) { await request(route({ id: 'eq.' + id }), { method: 'PATCH', body: { telegram_state: state, telegram_updated_at: new Date().toISOString() } }); },
  };
}
