const ZONE = 'Asia/Singapore';
const DAY = 86400000;
// plan: start-of-week prompt · check: Friday check-in · follow: reminder for unanswered check-ins
// deadlines: days before an official (school) deadline when a reminder is posted at DEADLINE_TIME.
const SCHEDULE = {plan:'mon@09:00', check:'fri@18:00', follow:'sat@18:00', deadlines:[7,3,1,0]};
const DEADLINE_TIME = '09:00';
const DAYS = ['sun','mon','tue','wed','thu','fri','sat'];
const WEEKDAY_NAMES = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
// Completed task cards stay visible for this long, then the bot removes them (Telegram allows 48h).
const CLEANUP_AFTER = DAY;
// Help, lists and error notices remove themselves after these delays.
const SHORT_TTL = 2 * 60000;
const LONG_TTL = 10 * 60000;

function localDate_(now) {
  return Utilities.formatDate(new Date(now), ZONE, 'yyyy-MM-dd');
}

function validDate_(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function addDays_(date, days) {
  return new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10);
}

function weekOf_(date) {
  const time = Date.parse(date);
  const day = new Date(time).getUTCDay();
  return new Date(time - ((day + 6) % 7) * DAY).toISOString().slice(0, 10);
}

function slotTime_(now, slot) {
  const [day, time] = slot.split('@');
  return {day, time, today:DAYS[new Date(localDate_(now)).getUTCDay()],
    clock:Utilities.formatDate(new Date(now), ZONE, 'HH:mm')};
}

function dueSlot_(now, slot) {
  const {day, time, today, clock} = slotTime_(now, slot);
  return today === day && clock >= time;
}

function deadlineDays_(date, today) {
  return Math.round((Date.parse(date) - Date.parse(today)) / DAY);
}

// The check-in day this task belongs to: this week's check-in if it has not passed, else next week's.
function defaultDue_(now, checkSlot) {
  const {day, time} = slotTime_(now, checkSlot);
  const today = localDate_(now);
  const offset = (DAYS.indexOf(day) - new Date(today).getUTCDay() + 7) % 7;
  const due = addDays_(today, offset);
  return offset === 0 && Utilities.formatDate(new Date(now), ZONE, 'HH:mm') >= time ? addDays_(due, 7) : due;
}

// Accepts 18/12, 18/12/2026, 18-12-26 and 2026-12-18. Day/month order follows Singapore usage.
function parseDate_(text, today) {
  const value = String(text || '').trim();
  if (validDate_(value)) return value;
  const match = value.match(/^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2}|\d{4}))?$/);
  if (!match) return null;
  const pad = number => String(number).padStart(2, '0');
  const year = match[3] ? (match[3].length === 2 ? '20' + match[3] : match[3]) : today.slice(0, 4);
  let date = year + '-' + pad(match[2]) + '-' + pad(match[1]);
  if (!validDate_(date)) return null;
  // Without a year, a date more than 60 days in the past means next year.
  if (!match[3] && deadlineDays_(date, today) < -60) date = (Number(year) + 1) + date.slice(4);
  return validDate_(date) ? date : null;
}

function showDate_(date) {
  if (!date) return 'No date';
  return WEEKDAY_NAMES[new Date(date).getUTCDay()] + ' ' + date.slice(8, 10) + '/' + date.slice(5, 7);
}

function showTime_(slot) {
  const [day, time] = slot.split('@');
  const [hour, minute] = time.split(':');
  const names = {sun:'Sunday', mon:'Monday', tue:'Tuesday', wed:'Wednesday',
    thu:'Thursday', fri:'Friday', sat:'Saturday'};
  return names[day] + ' ' + (Number(hour) % 12 || 12) + (minute === '00' ? '' : ':' + minute) +
    (Number(hour) >= 12 ? ' PM' : ' AM');
}

function schedule_(db, chat) {
  const stored = db.get('Settings', 'schedule:' + chat) || {};
  const result = {...SCHEDULE};
  for (const key of Object.keys(SCHEDULE)) if (stored[key]) result[key] = stored[key];
  return result;
}

function weeklyCheckTime_(db, chat) {
  return showTime_(schedule_(db, chat).check) + ' (Singapore time)';
}

function relativeDays_(days) {
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days < 0) return Math.abs(days) + (days === -1 ? ' day' : ' days') + ' ago';
  return 'in ' + days + ' days';
}

function escapeHtml_(value) {
  return String(value).replace(/[&<>"]/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[char]));
}

function mention_(id, name) {
  return '<a href="tg://user?id=' + id + '">' + escapeHtml_(name) + '</a>';
}

// @username when known (pings and reads naturally), otherwise a link mention that also pings.
function who_(db, chat, user) {
  const member = db.get('Members', chat + ':' + user);
  if (member?.username) return '@' + escapeHtml_(member.username);
  return mention_(user, member?.name || 'Member');
}

// A plain label that does not notify, for edited messages and summaries.
function label_(db, chat, user) {
  const member = db.get('Members', chat + ':' + user);
  return escapeHtml_(member?.name || (member?.username ? '@' + member.username : 'Member'));
}

function buttons_(rows) {
  return {inline_keyboard: rows.map(row => row.map(([text, callback_data]) => ({text, callback_data})))};
}

function textChunks_(lines, limit = 3500) {
  const chunks = [];
  let current = '';
  for (const line of lines) {
    const part = line.slice(0, limit);
    if (current && current.length + part.length + 1 > limit) {
      chunks.push(current);
      current = '';
    }
    current += (current ? '\n' : '') + part;
  }
  if (current) chunks.push(current);
  return chunks;
}

function shorten_(text, length) {
  const value = String(text);
  return value.length > length ? value.slice(0, length - 1) + '…' : value;
}
