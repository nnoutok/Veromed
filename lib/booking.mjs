
const attempts = new Map();
const json = (data, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
const unavailable = "Онлайн-запис ще не активовано. Зателефонуйте за номером +380 67 332 33 84.";

export async function handleBookingRequest(request, env, send = fetch) {
  const url = new URL(request.url);
  const ready = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
  if (url.pathname === "/api/booking/status") {
    if (request.method !== "GET") return json({ ok: false }, 405);
    return json({ ready });
  }
  if (request.method !== "POST") return json({ ok: false, message: "Метод не підтримується." }, 405);
  const origin = request.headers.get("origin");
  if (!origin || origin !== url.origin) return json({ ok: false, message: "Недозволене джерело запиту." }, 403);
  if (!request.headers.get("content-type")?.startsWith("application/json")) return json({ ok: false, message: "Неправильний формат запиту." }, 415);
  if (!ready) return json({ ok: false, message: unavailable }, 503);
  let data;
  try {
    if (!request.body) return json({ ok: false, message: "Порожній запит." }, 400);
    const reader = request.body.getReader();
    const chunks = []; let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 4096) { await reader.cancel(); return json({ ok: false, message: "Завеликий запит." }, 413); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    data = JSON.parse(new TextDecoder().decode(bytes));
  } catch { return json({ ok: false, message: "Перевірте заповнення форми." }, 400); }
  const name = typeof data?.name === "string" ? data.name.trim() : "";
  const phone = typeof data?.phone === "string" ? data.phone : "";
  if (name.length < 2 || name.length > 80 || /[\x00-\x1f\x7f]/.test(name) || !/^\+380[1-9]\d{8}$/.test(phone) || data.website) {
    return json({ ok: false, message: "Вкажіть ім’я та коректний український номер." }, 400);
  }
  // Bounded, short-lived abuse protection; no names or phones retained here.
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) {
    const now = Date.now();
    for (const [key, entry] of attempts) if (now - entry.start > 60000) attempts.delete(key);
    const entry = attempts.get(ip) || { start: now, count: 0 };
    if (entry.count >= 3 || (!attempts.has(ip) && attempts.size >= 5000)) return json({ ok: false, message: "Зачекайте хвилину перед повторною заявкою або зателефонуйте нам." }, 429);
    entry.count++; attempts.set(ip, entry);
  }
  const text = ["Нова заявка · VeroMed Ужгород", "", `Ім’я: ${name}`, `Телефон: ${phone}`, "", "Послуга: консультація флеболога + УЗД вен двох ніг", "Лікар: Палчей Василь Сергійович", "Вартість: 750 грн", "Адреса: м. Ужгород, вул. Минайська, 50", `Час: ${new Date().toLocaleString("uk-UA", { timeZone: "Europe/Kyiv" })}`].join("\n");
  try {
    const response = await send(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, ...(env.TELEGRAM_MESSAGE_THREAD_ID ? { message_thread_id: Number(env.TELEGRAM_MESSAGE_THREAD_ID) } : {}) }),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json();
    if (!response.ok || result.ok !== true) throw new Error("Delivery failed");
    return json({ ok: true });
  } catch { return json({ ok: false, message: "Не вдалося підтвердити надсилання заявки. Зателефонуйте за номером +380 67 332 33 84." }, 502); }
}
