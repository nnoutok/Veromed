export const statuses = { new: 'Нова', processing: 'У роботі', booked: 'Записано', declined: 'Не записано' };
export class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function dayInKyiv(value = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
}
export function validDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value || '') && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
export function dateRange(params) {
  const to = params.get('to') || dayInKyiv();
  if (!validDay(to)) throw new AppError(400, 'Перевірте кінцеву дату.');
  const from = params.get('from') || new Date(Date.parse(to) - 29 * 86400000).toISOString().slice(0, 10);
  if (!validDay(from) || !validDay(to) || from > to || Date.parse(to)-Date.parse(from) > 365*86400000) throw new AppError(400, 'Оберіть коректний період, не довший за рік.');
  return { from, to };
}
export function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  const national = digits.startsWith('380') ? digits.slice(3) : digits.startsWith('0') ? digits.slice(1) : digits;
  return /^[1-9]\d{8}$/.test(national) ? '+380' + national : null;
}
export function leadInput(input, editing = false) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError(400, 'Перевірте дані заявки.');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const phone = normalizePhone(input.phone);
  const status = input.status || 'new';
  const notes = input.notes ?? '';
  const appointment = input.appointment_local || null;
  if (name.length < 2 || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new AppError(400, 'Вкажіть ім’я від 2 до 80 символів.');
  if (!phone) throw new AppError(400, 'Вкажіть коректний український номер телефону.');
  if (!Object.hasOwn(statuses, status)) throw new AppError(400, 'Невідомий статус заявки.');
  if (typeof notes !== 'string' || notes.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(notes)) throw new AppError(400, 'Коментар має містити до 2000 символів.');
  if (appointment && (typeof appointment !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(appointment) || !validDay(appointment.slice(0,10)))) throw new AppError(400, 'Перевірте дату й час прийому.');
  if (editing && (!Number.isSafeInteger(input.version) || input.version < 1)) throw new AppError(400, 'Оновіть заявку й повторіть збереження.');
  return { name, phone, status, notes: notes.trim(), appointment_local: status === 'booked' ? appointment : null, ...(editing ? { version: input.version } : {}) };
}
export const isUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value || '');
export function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\s]*[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}
