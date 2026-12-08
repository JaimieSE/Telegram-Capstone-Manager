const ZONE = 'Asia/Singapore';
const DAY = 86400000;
const SCHEDULE = {brief:'mon@09:00', check:'fri@18:00', follow:'sat@18:00',
  report:'sun@20:00', deadlines:[3,1]};
const DAYS = ['sun','mon','tue','wed','thu','fri','sat'];

function localDate_(now) {
  return Utilities.formatDate(new Date(now), ZONE, 'yyyy-MM-dd');
}

function validDate_(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function weekOf_(date) {
  const time = Date.parse(date);
  const day = new Date(time).getUTCDay();
  return new Date(time - ((day + 6) % 7) * DAY).toISOString().slice(0, 10);
}

function dueSlot_(now, slot) {
  const [day, time] = slot.split('@');
  const today = localDate_(now);
  return DAYS[new Date(today).getUTCDay()] === day &&
    Utilities.formatDate(new Date(now), ZONE, 'HH:mm') >= time;
}

function deadlineDays_(date, today) {
  return Math.round((Date.parse(date) - Date.parse(today)) / DAY);
}

function weeklyCheckTime_(db, chat) {
  const [day, time] = (db.get('Settings', 'schedule:' + chat)?.check || SCHEDULE.check).split('@');
  const weekdays = {sun:'Sunday', mon:'Monday', tue:'Tuesday', wed:'Wednesday',
    thu:'Thursday', fri:'Friday', sat:'Saturday'};
  const [hour, minute] = time.split(':');
  return weekdays[day] + ' at ' + (Number(hour) % 12 || 12) + ':' + minute +
    (Number(hour) >= 12 ? ' PM' : ' AM') + ' Singapore time';
}

function escapeHtml_(value) {
  return String(value).replace(/[&<>]/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[char]));
}

function mention_(id, name) {
  return '<a href="tg://user?id=' + id + '">' + escapeHtml_(name) + '</a>';
}

function taskLine_(task, today) {
  const late = overdue_(task, today) ? ' ⚠ OVERDUE' : '';
  return task.id + ' · ' + task.description.slice(0, 105) + ' · ' + task.priority +
    ' · ' + task.category + (task.deadline ? ' · ' + task.deadline : '') + late;
}

function overdue_(task, today) {
  return task.status === 'open' && !!task.deadline && task.deadline < today;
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

function progressInput_(text) {
  const [remark, blocker = '', eta = '', ...extra] = text.split('|').map(part => part.trim());
  if (!remark || remark.length > 800 || blocker.length > 400 || extra.length ||
      (eta && !validDate_(eta))) return null;
  return {remark, blocker, eta};
}
