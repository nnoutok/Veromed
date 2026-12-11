import { randomUUID } from 'node:crypto';
import { handleBookingRequest as telegramOnly } from './original-booking.mjs';
import { createStore } from './supabase.mjs';
import { leadInput, isUuid, AppError } from './validation.mjs';
import { notifyTelegram } from './telegram.mjs';
const response = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleBookingRequest(request, env, send = fetch, { store: suppliedStore } = {}) {
  // Existing Telegram-only installation continues to work until Supabase is configured.
  const enabled = Boolean(env.SUPABASE_URL || env.SUPABASE_SECRET_KEY || suppliedStore);
  if (!enabled) return telegramOnly(request, env, send);
  const configured = Boolean((suppliedStore || (env.SUPABASE_URL && env.SUPABASE_SECRET_KEY)) && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
  const url = new URL(request.url);
  if (url.pathname === '/api/booking/status') return response({ ready: request.method === 'GET' && configured }, request.method === 'GET' ? 200 : 405);
  if (request.method !== 'POST') return response({ ok: false }, 405);
  if (request.headers.get('origin') !== url.origin) return response({ ok: false }, 403);
  if (!request.headers.get('content-type')?.startsWith('application/json')) return response({ ok: false }, 415);
  if (!configured) return response({ ok: false, message: 'Онлайн-запис тимчасово недоступний. Зателефонуйте: +380 67 332 33 84.' }, 503);
  try {
    if (!request.body) throw new AppError(400, 'Перевірте дані заявки.');
    const reader = request.body.getReader(); const chunks = []; let size = 0;
    while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 4096) { await reader.cancel(); throw new AppError(413, 'Завеликий запит.'); } chunks.push(Buffer.from(value)); }
    let data; try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new AppError(400, 'Перевірте дані заявки.'); }
    if (data?.website) throw new AppError(400, 'Перевірте дані заявки.');
    const values = leadInput({ name: data?.name, phone: data?.phone });
    if (data?.bookingId && !isUuid(data.bookingId)) throw new AppError(400, 'Оновіть сторінку та повторіть запис.');
    const store = suppliedStore || createStore(env, send);
    const lead = await store.insert({ id: data?.bookingId || randomUUID(), name: values.name, phone: values.phone, source: 'website' });
    // Durable storage is the acceptance boundary. A Telegram outage must not lose a lead.
    try { await notifyTelegram(store, lead.id, env, send); } catch { /* Kept in CRM for manual retry. */ }
    return response({ ok: true });
  } catch (error) {
    return response({ ok: false, message: error instanceof AppError ? error.message : 'Не вдалося зберегти заявку. Спробуйте ще раз або зателефонуйте: +380 67 332 33 84.' }, error instanceof AppError ? error.status : 503);
  }
}
