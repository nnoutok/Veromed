export async function notifyTelegram(store, id, env, send = fetch, retry = false) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return 'unconfigured';
  const lead = await store.claimTelegram(id, retry);
  if (!lead) return 'skipped';
  const text = ['Нова заявка · VeroMed Ужгород', '', `Ім’я: ${lead.name}`, `Телефон: ${lead.phone}`, '',
    'Послуга: консультація флеболога + УЗД вен двох ніг', 'Лікар: Палчей Василь Сергійович',
    'Вартість: 750 грн', 'Адреса: м. Ужгород, вул. Минайська, 50',
    `Час: ${new Date(lead.created_at).toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv' })}`, 'Заявку збережено в CRM.'].join('\n');
  let state = 'unknown';
  try {
    const response = await send(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, ...(env.TELEGRAM_MESSAGE_THREAD_ID ? { message_thread_id: Number(env.TELEGRAM_MESSAGE_THREAD_ID) } : {}) }),
      signal: AbortSignal.timeout(7000),
    });
    const result = await response.json();
    state = response.ok && result.ok === true ? 'sent' : 'failed';
  } catch { /* Transport failure may happen after delivery: do not retry automatically. */ }
  try { await store.setTelegram(id, state); } catch { /* Remains 'sending'; a manual retry is available after two minutes. */ }
  return state;
}
