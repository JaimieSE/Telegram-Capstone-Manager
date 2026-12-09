// ---- Store.js ----
const TABLES = ['Tasks','Members','ProgressHistory','Checkins','Settings',
  'ConversationStates','ProcessedUpdates','ScheduledJobs','AuditLogs','Deadlines'];

function ensureTable_(spreadsheet, name) {
  let sheet = spreadsheet.getSheetByName(name);
  if (!sheet) sheet = spreadsheet.insertSheet(name);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, 2).setValues([['Key','Record (JSON)']]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

class Store {
  constructor(spreadsheet) {
    this.spreadsheet = spreadsheet;
    this.loaded = {};
  }

  table(name) {
    if (!this.loaded[name]) {
      // Tabs added in later releases are created on first use, so no re-initialization is needed.
      const sheet = this.spreadsheet.getSheetByName(name) || ensureTable_(this.spreadsheet, name);
      const rows = sheet.getLastRow() > 1
        ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues() : [];
      this.loaded[name] = {sheet, rows: new Map(rows.map(([key, value], index) =>
        [key, {row: index + 2, value: JSON.parse(value)}]))};
    }
    return this.loaded[name];
  }

  get(name, key) {
    return this.table(name).rows.get(key)?.value;
  }

  all(name) {
    return Array.from(this.table(name).rows, ([key, record]) => [key, record.value]);
  }

  put(name, key, value) {
    const {sheet, rows} = this.table(name);
    const existing = rows.get(key);
    const row = existing?.row ?? sheet.getLastRow() + 1;
    if (row > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 200);
    sheet.getRange(row, 1, 1, 2).setNumberFormat('@').setValues([[key, JSON.stringify(value)]]);
    rows.set(key, {row, value});
  }

  prune(name, predicate, limit = 100) {
    const {sheet, rows} = this.table(name);
    const expired = [...rows.values()].filter(entry => predicate(entry.value))
      .slice(0, limit).sort((a, b) => b.row - a.row);
    // Delete contiguous ranges from bottom to top so row numbers remain valid.
    while (expired.length) {
      const end = expired.shift().row;
      let start = end;
      while (expired[0]?.row === start - 1) start = expired.shift().row;
      sheet.deleteRows(start, end - start + 1);
    }
    delete this.loaded[name];
  }
}

class EventWrites {
  constructor(store) {
    this.store = store;
    this.writes = new Map();
  }

  get(table, key) {
    return this.writes.get(table + ':' + key)?.[2] ?? this.store.get(table, key);
  }

  all(table) {
    const rows = new Map(this.store.all(table));
    for (const [name, key, value] of this.writes.values()) {
      if (name === table) rows.set(key, value);
    }
    return [...rows];
  }

  put(table, key, value) {
    this.writes.set(table + ':' + key, [table, key, value]);
  }
}

function locked_(work) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return work();
  } finally {
    try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
}

function settings_() {
  return PropertiesService.getScriptProperties().getProperties();
}

function database_(config) {
  return new Store(SpreadsheetApp.openById(config.SHEET_ID));
}

// ---- Domain.js ----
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

const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const MONTH_WORD = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE_PATTERNS = [
  [new RegExp('(?:^|\\s)(\\d{4})-(\\d{1,2})-(\\d{1,2})(?=$|[\\s,:;.|)-])', 'i'), m => [m[3], m[2], m[1]]],
  [new RegExp('(?:^|\\s)(\\d{1,2})[/.-](\\d{1,2})(?:[/.-](\\d{4}|\\d{2}))?(?=$|[\\s,:;.|)-])', 'i'), m => [m[1], m[2], m[3]]],
  [new RegExp('(?:^|\\s)(\\d{1,2})(?:st|nd|rd|th)?\\s+' + MONTH_WORD + '\\.?(?:,?\\s+(\\d{4}))?(?=$|[\\s,:;.|)-])', 'i'),
    m => [m[1], MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, m[3]]],
  [new RegExp('(?:^|\\s)' + MONTH_WORD + '\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?=$|[\\s,:;.|)-])', 'i'),
    m => [m[2], MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, m[3]]],
];

function buildDate_(day, month, year, today) {
  const pad = number => String(number).padStart(2, '0');
  const full = year ? (String(year).length === 2 ? '20' + year : String(year)) : today.slice(0, 4);
  let date = full + '-' + pad(month) + '-' + pad(day);
  if (!validDate_(date)) return null;
  // Without a year, a date more than 60 days in the past means next year.
  if (!year && deadlineDays_(date, today) < -60) date = (Number(full) + 1) + date.slice(4);
  return validDate_(date) ? date : null;
}

// Finds a date anywhere in the text: 18/12, 18/12/2026, 18.12, 2026-12-18, 18 Dec, Dec 18th, 18 December 2026.
// Day/month order follows Singapore usage. Returns the date and the text with the date removed.
function extractDate_(text, today) {
  const value = String(text || '');
  for (const [pattern, parts] of DATE_PATTERNS) {
    const match = value.match(pattern);
    if (!match) continue;
    const [day, month, year] = parts(match);
    const date = buildDate_(day, month, year, today);
    if (!date) return {date:null, rest:value, found:true};
    const rest = (value.slice(0, match.index) + ' ' + value.slice(match.index + match[0].length))
      .replace(/\s+/g, ' ').trim().replace(/^[\s\-–—:;,|]+|[\s\-–—:;,|]+$/g, '').trim();
    return {date, rest, found:true};
  }
  return {date:null, rest:value.trim(), found:false};
}

function parseDate_(text, today) {
  const {date, rest} = extractDate_(text, today);
  return date && !rest ? date : null;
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

// ---- Telegram.js ----
const FETCH_BUDGET = 4000;
const BACKGROUND_BUDGET = 3000;
const CHAT_INTERVAL = 3500;

function telegram_(config, method, payload) {
  let response;
  try {
    response = UrlFetchApp.fetch('https://api.telegram.org/bot' + config.BOT_TOKEN + '/' + method,
      {method:'post', contentType:'application/json', payload:JSON.stringify(payload),
        muteHttpExceptions:true, followRedirects:false});
  } catch (_) {
    return {code:0};
  }
  const code = response.getResponseCode();
  try {
    return {...JSON.parse(response.getContentText()), code};
  } catch (_) {
    return {code};
  }
}

function enqueue_(db, key, chat, text, options = {}) {
  if (db.get('ScheduledJobs', key)) return;
  const {background = false, effect, method = 'sendMessage', params = {}, next, ttl,
    thread = db.get('Settings', 'group:' + chat)?.thread} = options;
  db.put('ScheduledJobs', key, {kind:'outbox', state:'pending', chat, method, background,
    effect, ttl, next, payload:{chat_id:chat, ...(text ? {text} : {}),
      ...(method === 'sendMessage' && thread ? {message_thread_id:thread} : {}), ...params}, at:Date.now()});
}

function removeMessage_(db, chat, message, delay = 0) {
  if (!message) return;
  enqueue_(db, 'delete:' + chat + ':' + message, chat, '', {method:'deleteMessage',
    next:delay ? Date.now() + delay : undefined, params:{message_id:Number(message)}});
}

// Silent reply in the sender's topic. ttl removes it again so help and notices do not pile up.
function reply_(db, event, text, options = {}) {
  enqueue_(db, 'reply:' + event.id, event.chat, text, {ttl:SHORT_TTL, ...options,
    thread:event.thread || null,
    params:{disable_notification:true, parse_mode:'HTML', ...options.params}});
}

function deliver_(db, config, limit, now = Date.now()) {
  const date = localDate_(now);
  const meter = db.get('Settings', 'meter:' + date) || {fetch:0, runtime:0};
  const jobs = db.all('ScheduledJobs').filter(([, job]) => job.kind === 'outbox' &&
    job.chat === config.GROUP_ID &&
    ['pending','sending'].includes(job.state) && (!job.next || job.next <= now))
    .sort((a,b) => Number(b[1].method === 'deleteMessage') - Number(a[1].method === 'deleteMessage') ||
      Number(a[1].background) - Number(b[1].background) || a[1].at - b[1].at);
  let attempted = false;
  for (const [key, job] of jobs) {
    const safeRetry = job.method !== 'sendMessage';
    if (job.state === 'sending' && !safeRetry) {
      db.put('ScheduledJobs', key, {...job, state:'uncertain'});
      continue;
    }
    if (job.effect?.type === 'prompt') {
      const state = db.get('ConversationStates', job.effect.key);
      if (!state || state.promptKey !== key || state.expires <= now) {
        db.put('ScheduledJobs', key, {...job, state:'skipped'});
        continue;
      }
    }
    if (job.effect?.type === 'slot') {
      const record = db.get(job.effect.table, job.effect.key);
      if (!record || record[job.effect.field + 'Job'] !== key) {
        db.put('ScheduledJobs', key, {...job, state:'skipped'});
        continue;
      }
    }
    if (job.effect?.type === 'cardEdit') {
      const task = db.get('Tasks', job.effect.task);
      if (!task?.card || task.card !== String(job.payload.message_id)) {
        db.put('ScheduledJobs', key, {...job, state:'skipped'});
        continue;
      }
      // Always send the latest card text, even if several edits were queued.
      const card = cardMessage_(db, task, now);
      job.payload = {...job.payload, text:card.text, reply_markup:card.markup};
    }
    if (job.effect?.type === 'dashboard' || job.effect?.type === 'dashboardEdit') {
      if (db.get('Settings', 'dashboard:' + job.chat)?.pending !== key) {
        db.put('ScheduledJobs', key, {...job, state:'skipped'});
        continue;
      }
      if (job.effect.type === 'dashboardEdit') {
        job.payload = {...job.payload, text:dashboardText_(db, job.chat, now)};
      }
    }
    if (limit <= 0 || meter.fetch >= FETCH_BUDGET) break;
    if (job.background && (meter.fetch >= BACKGROUND_BUDGET || meter.runtime >= 3300000)) continue;
    const paceKey = 'pace:' + job.chat;
    const pace = job.method === 'sendMessage' ? db.get('Settings', paceKey) || 0 : 0;
    if (pace > now || (db.get('Settings', 'telegramBackoff') || 0) > now) continue;
    const attempt = (job.attempt || 0) + 1;
    if (job.method === 'sendMessage') db.put('Settings', paceKey, now + CHAT_INTERVAL);
    db.put('Settings', 'meter:' + date, {...meter, fetch:++meter.fetch});
    db.put('ScheduledJobs', key, {...job, state:'sending', attempt});
    SpreadsheetApp.flush();
    const result = telegram_(config, job.method, job.payload);
    attempted = true;
    limit--;
    const unchanged = (job.method === 'editMessageText' && /message is not modified/i.test(result.description || '')) ||
      (job.method === 'deleteMessage' && /message to delete not found/i.test(result.description || ''));
    if (result.ok || unchanged) {
      applyDelivery_(db, job, key, result.result);
      db.put('ScheduledJobs', key, {...job, state:'sent', attempt, sent:Date.now()});
    } else if (result.code === 429 || (safeRetry && (result.code === 0 || result.code >= 500))) {
      const delay = Math.max(5, result.parameters?.retry_after || Math.min(900, 2 ** attempt * 5));
      if (result.code === 429) db.put('Settings', 'telegramBackoff', now + delay * 1000);
      db.put('ScheduledJobs', key, {...job, state:attempt >= 8 ? 'failed' : 'pending',
        attempt, next:now + delay * 1000, code:result.code});
    } else {
      db.put('ScheduledJobs', key, {...job, attempt, code:result.code,
        state:result.code === 0 || result.code >= 500 ? 'uncertain' : 'failed'});
      if (result.code === 0) db.put('Settings', 'telegramBackoff', now + 300000);
    }
  }
  return attempted;
}

function applyDelivery_(db, job, key, result) {
  const effect = job.effect;
  const message = result?.message_id ? String(result.message_id) : '';
  if (job.ttl && message) removeMessage_(db, job.chat, message, job.ttl);
  if (!effect) return;
  if (effect.type === 'prompt') {
    const state = db.get('ConversationStates', effect.key);
    if (state?.promptKey === key) {
      db.put('ConversationStates', effect.key, {...state, prompt:message});
    }
  }
  if (effect.type === 'slot') {
    const record = db.get(effect.table, effect.key);
    if (record?.[effect.field + 'Job'] !== key) return;
    db.put(effect.table, effect.key, {...record, [effect.field]:message});
    if (effect.pin) enqueue_(db, 'pin:' + key, job.chat, '', {method:'pinChatMessage',
      params:{message_id:Number(message), disable_notification:true}});
    // A completed card is tidied away later; the record stays in the Sheet and on the board.
    if (effect.table === 'Tasks' && record.status !== 'open') {
      removeMessage_(db, job.chat, message, CLEANUP_AFTER);
    }
  }
  if (effect.type === 'dashboardEdit') {
    const record = db.get('Settings', effect.key);
    db.put('Settings', effect.key, {...record, text:job.payload.text});
  }
  if (effect.type === 'dashboard') {
    const record = db.get('Settings', 'dashboard:' + job.chat);
    if (record?.pending !== key) return;
    enqueue_(db, 'pin:' + key, job.chat, '', {method:'pinChatMessage',
      params:{message_id:Number(message), disable_notification:true}});
    db.put('Settings', 'dashboard:' + job.chat, {message, text:job.payload.text});
  }
}

function acknowledge_(config, db, event, notice) {
  if (!event.callbackId) return;
  const key = 'meter:' + localDate_(Date.now());
  const meter = db.get('Settings', key) || {fetch:0, runtime:0};
  if (meter.fetch >= FETCH_BUDGET || (db.get('Settings', 'telegramBackoff') || 0) > Date.now()) return;
  db.put('Settings', key, {...meter, fetch:meter.fetch + 1});
  const result = telegram_(config, 'answerCallbackQuery', {callback_query_id:event.callbackId,
    ...(notice ? {text:notice} : {})});
  if (result.code === 429) {
    db.put('Settings', 'telegramBackoff', Date.now() + (result.parameters?.retry_after || 5) * 1000);
  }
}

// ---- Handlers.js ----
const MEMBER_HELP = [
  '<b>Your tasks</b>',
  '/task what you are doing — Add a task for yourself. It is due on the next check-in day.',
  '/task what you are doing | 18/12 — Add a task with its own due date.',
  '/mine — Your open tasks and their IDs.',
  '/done T2 — Mark a task done (any order; /done T2 T4 for several). Or tap ✅ on its card.',
  '/tasks — Everyone’s open tasks.',
  '/edit T3 new wording | 18/12 — Change a task’s wording and/or due date. <code>/edit T3 | 18/12</code> changes only the date.',
  '/cancel T3 — Remove one of your tasks.',
  '/deadline 18/12 Final report — Add an official school deadline.',
  '/deadlines — Official school deadlines and their IDs.',
  '/deldeadline D1 — Remove a deadline you added.',
  '/help — This list.',
];
const ADMIN_HELP = [
  '',
  '<b>Admin</b>',
  '/task @name what they are doing — Add a task for someone else. Or reply to their message with /task.',
  '/assign T3 @name — Hand a task to someone else.',
  '/deldeadline D1 — Remove any official deadline.',
  '/schedule — Show or change check-in times, e.g. <code>/schedule check fri@18:00</code>.',
  '/board — Refresh the pinned board. <code>/board reset</code> posts and pins a new one.',
  '/setup — Run in a new group or topic: makes it the bot’s home (cards, check-ins, board) and checks permissions.',
  '/setup deadlines — Post official school deadline reminders in this topic instead.',
  '/enable — Let the bot take commands in this topic too. /disable — Ignore commands here.',
  '/manual — Re-post and pin the user manual.',
  '/quota — Telegram usage and delivery queue.',
];
const BOT_COMMANDS = new Set(['edit','done','start','help','join','task','mine','tasks','cancel','deadlines',
  'assign','deadline','deldeadline','schedule','board','dashboard','quota','setup','identify','enable','disable','manual']);
const ADMIN_COMMANDS = new Set(['manual','assign','schedule','board','dashboard','quota']);

function handleEvent_(db, event, at) {
  const {chat, user, command, args} = event;
  const key = chat + ':' + user;
  const member = registerMember_(db, event);
  const admin = member.role === 'admin';
  const say = (text, ttl = SHORT_TTL) => reply_(db, event, text, {ttl});
  // Errors keep the user's message so they can see what to fix; nothing was recorded.
  const fail = text => {
    event.keep = true;
    say(text);
  };
  if (command === 'setup' || command === 'identify') {
    if (!admin) return;
    return setupReport_(db, event);
  }
  if (command === 'enable' || command === 'disable') {
    if (!admin) return;
    return toggleTopic_(db, event);
  }
  if (event.callbackId) {
    if (event.text.startsWith('c:')) return taskButton_(db, event, key, at);
    return 'This button has expired.';
  }
  if (!command) {
    const state = db.get('ConversationStates', key);
    if (!state || state.expires <= at || !state.prompt || state.prompt !== event.replyTo) return;
    if (state.type === 'progress') return saveProgress_(db, event, key, state, at, fail);
    return;
  }
  if (command === 'help' || command === 'start') {
    const schedule = schedule_(db, chat);
    return say([...MEMBER_HELP, ...(admin ? ADMIN_HELP : []), '',
      '<b>How it works</b>',
      'Post your tasks at the start of the week. On ' + showTime_(schedule.check) +
        ' each task card pings its owner: tap ✅ Done or ❌ Not done. Tasks with their own due date also ping at ' +
        DEADLINE_TIME + ' that day.',
      'Commands and replies are removed once recorded. Finished cards clear themselves after a day.',
    ].join('\n'), LONG_TTL);
  }
  if (command === 'join') {
    return say('You’re in, ' + escapeHtml_(member.name) + '. Add a task with <code>/task what you are doing</code>.');
  }
  if (command === 'mine') {
    const tasks = openTasks_(db, chat).filter(task => task.owner === user);
    return say(['<b>Your open tasks</b>', ...(tasks.length ? tasks.map(task => taskLine_(db, task, at)) :
      ['None. Add one with <code>/task what you are doing</code>.'])].join('\n'), LONG_TTL);
  }
  if (command === 'tasks') {
    const tasks = openTasks_(db, chat);
    return say(['<b>Open tasks</b>', ...(tasks.length ? tasks.map(task =>
      label_(db, chat, task.owner) + ' — ' + taskLine_(db, task, at)) : ['None.'])].join('\n'), LONG_TTL);
  }
  if (command === 'deadlines') {
    const today = localDate_(at);
    const list = officialDeadlines_(db, chat, today);
    return say(['🎓 <b>Official deadlines</b>', ...(list.length ? list.map(item =>
      '<code>' + item.id + '</code> ' + showDate_(item.date) + ' — ' + escapeHtml_(item.title) +
      ' (' + relativeDays_(deadlineDays_(item.date, today)) + ')') : ['None added yet.'])].join('\n'), LONG_TTL);
  }
  if (command === 'task') return createTask_(db, event, member, at, fail);
  if (command === 'done') return doneCommand_(db, event, at, fail);
  if (command === 'edit') return editTask_(db, event, admin, at, fail);
  if (command === 'cancel') {
    const task = taskById_(db, chat, args.split(/\s+/)[0] || '');
    if (!task || task.status !== 'open') return fail('No open task with that ID. Use /mine to see yours.');
    if (task.owner !== user && !admin) return fail('Only the task owner or an admin can cancel it.');
    audit_(db, event, 'cancel', task.id, at);
    db.put('Tasks', task.id, {...task, status:'cancelled', closedAt:at, version:task.version + 1,
      lastEvent:event.id, cardJob:''});
    removeMessage_(db, chat, task.card);
    refreshDashboard_(db, chat, at);
    return;
  }
  if (!BOT_COMMANDS.has(command)) return fail('Commands are listed in /help.');
  if (ADMIN_COMMANDS.has(command) && !admin) return fail('Only an admin can use /' + command + '.');
  if (command === 'assign') {
    const [taskId, handle] = args.split(/\s+/);
    const task = taskById_(db, chat, taskId || '');
    const owner = findMember_(db, chat, handle || '');
    if (!task || task.status !== 'open') return fail('No open task with that ID.');
    if (!owner) return fail('Use /assign T3 @name. That person must have used the bot once (e.g. /join).');
    audit_(db, event, 'assign', task.id, at);
    const updated = {...task, owner:owner.user, version:task.version + 1, check:null, lastEvent:event.id};
    db.put('Tasks', task.id, updated);
    postCard_(db, updated, at, {ping:true});
    refreshDashboard_(db, chat, at);
    return;
  }
  if (command === 'deadline') return addDeadline_(db, event, at, fail);
  if (command === 'deldeadline') {
    const item = db.get('Deadlines', (args.split(/\s+/)[0] || '').toUpperCase());
    if (!item || item.chat !== chat || item.status !== 'active') return fail('No active deadline with that ID. See /deadlines.');
    if (item.createdBy !== user && !admin) return fail('Only the person who added ' + item.id + ' or an admin can remove it.');
    audit_(db, event, 'deldeadline', item.id, at);
    db.put('Deadlines', item.id, {...item, status:'removed', noteJob:''});
    removeMessage_(db, chat, item.note);
    refreshDashboard_(db, chat, at);
    return;
  }
  if (command === 'board' || command === 'dashboard') {
    refreshDashboard_(db, chat, at, args === 'reset' ? event.id : undefined);
    return;
  }
  if (command === 'schedule') return configureSchedule_(db, event, fail);
  if (command === 'quota') return say(quotaReport_(db, at), LONG_TTL);
  if (command === 'manual') return postManual_(db, chat, at);
}

function registerMember_(db, event) {
  const key = event.chat + ':' + event.user;
  const existing = db.get('Members', key);
  const name = event.name || existing?.name || 'Member';
  const username = event.username || existing?.username || '';
  if (existing && existing.name === name && (existing.username || '') === username) return existing;
  const member = {chat:event.chat, user:event.user, role:'member', ...existing, name, username};
  db.put('Members', key, member);
  return member;
}

function findMember_(db, chat, handle) {
  const value = handle.replace(/^@/, '').toLowerCase();
  if (!value) return null;
  return groupMembers_(db, chat).find(member => member.user === value ||
    (member.username || '').toLowerCase() === value) || null;
}

function groupMembers_(db, chat) {
  return db.all('Members').map(([, member]) => member).filter(member => member.chat === chat);
}

function groupTasks_(db, chat) {
  // Tasks from the first release stored their date as `deadline`.
  return db.all('Tasks').map(([, task]) => task.due || !task.deadline ? task : {...task, due:task.deadline})
    .filter(task => task.chat === chat);
}

function openTasks_(db, chat) {
  return groupTasks_(db, chat).filter(task => task.status === 'open')
    .sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999') || a.createdAt - b.createdAt);
}

function officialDeadlines_(db, chat, today) {
  return db.all('Deadlines').map(([, item]) => item)
    .filter(item => item.chat === chat && item.status === 'active' && item.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function taskById_(db, chat, id) {
  const task = db.get('Tasks', String(id).toUpperCase());
  if (task && !task.due && task.deadline) task.due = task.deadline;
  return task?.chat === chat ? task : null;
}

function taskLine_(db, task, now) {
  const late = task.due && task.due < localDate_(now) ? ' ⚠️ overdue' : '';
  return '<code>' + task.id + '</code> ' + escapeHtml_(shorten_(task.description, 80)) +
    ' · due ' + showDate_(task.due) + late + (task.check === 'remark' || task.check === 'answered' ? ' · ❌ not done' : '');
}

function audit_(db, event, action, target, at) {
  db.put('AuditLogs', event.id, {chat:event.chat, actor:event.user, action, target, at});
}

function nextId_(db, prefix) {
  const key = 'sequence:' + prefix;
  let number = (db.get('Settings', key) || 0) + 1;
  while (db.get(prefix === 'T' ? 'Tasks' : 'Deadlines', prefix + number)) number++;
  db.put('Settings', key, number);
  return prefix + number;
}

// /task description [| due]  ·  /task @name description [| due]  ·  reply to a message with /task
function createTask_(db, event, member, at, fail) {
  const {chat, user} = event;
  const admin = member.role === 'admin';
  let text = event.args;
  let owner = user;
  const handle = text.match(/^@(\w+)\s*/);
  if (handle) {
    const target = findMember_(db, chat, handle[1]);
    if (!target) return fail('I don’t know @' + escapeHtml_(handle[1]) + ' yet. Ask them to send /join once.');
    owner = target.user;
    text = text.slice(handle[0].length);
  } else if (event.sourceUser && event.sourceUser !== user && admin) {
    // Replying to a teammate's message assigns the task to them.
    registerMember_(db, {chat, user:event.sourceUser, name:event.sourceName, username:event.sourceUsername});
    owner = event.sourceUser;
  }
  if (owner !== user && !admin) return fail('Only an admin can add tasks for other people. Use <code>/task what you are doing</code>.');
  const [description, dueText, ...extra] = (text || event.source || '').split('|').map(part => part.trim());
  if (!description) {
    return fail('Tell me what you are working on, e.g. <code>/task making dashboard</code> or ' +
      '<code>/task making dashboard | 18/12</code>.');
  }
  if (description.length > 300 || extra.length) return fail('Keep the task to one line under 300 characters.');
  const today = localDate_(at);
  const due = dueText ? parseDate_(dueText, today) : defaultDue_(at, schedule_(db, chat).check);
  if (!due) return fail('I couldn’t read that date. Use a format like 18/12.');
  if (due < today) return fail('That due date has already passed.');
  const id = nextId_(db, 'T');
  const task = {id, chat, owner, description, due, status:'open', version:1, createdBy:user,
    creatorName:member.name, createdAt:at, lastEvent:event.id, check:null, carried:0};
  audit_(db, event, 'create', id, at);
  db.put('Tasks', id, task);
  postCard_(db, task, at, {ping:owner !== user});
  refreshDashboard_(db, chat, at);
}

function addDeadline_(db, event, at, fail) {
  const today = localDate_(at);
  const {date, rest:title, found} = extractDate_(event.args, today);
  if (!found || !title) {
    return fail('Include a date and a title, e.g. <code>/deadline 18/12 Final report</code> ' +
      '(<code>18 Dec</code>, <code>Dec 18</code> and <code>18/12/2026</code> also work).');
  }
  if (!date) return fail('That date doesn’t exist. Check the day and month (day first, e.g. 18/12).');
  if (date < today) return fail('That date has already passed.');
  if (title.length > 200) return fail('Keep the title under 200 characters.');
  const id = nextId_(db, 'D');
  const item = {id, chat:event.chat, date, title, status:'active', createdBy:event.user, createdAt:at};
  audit_(db, event, 'deadline', id, at);
  db.put('Deadlines', id, item);
  postDeadlineNote_(db, item, at, 'new');
  refreshDashboard_(db, event.chat, at);
}

function deadlineNoteText_(item, today, kind) {
  const days = deadlineDays_(item.date, today);
  const heading = kind === 'new' ? '🎓 <b>OFFICIAL DEADLINE ADDED</b>' :
    days === 0 ? '🚨 <b>OFFICIAL DEADLINE TODAY</b>' : '🎓 <b>OFFICIAL DEADLINE — ' + relativeDays_(days).toUpperCase() + '</b>';
  return [heading, escapeHtml_(item.title), '<b>Due:</b> ' + showDate_(item.date) + '/' + item.date.slice(0, 4) +
    ' (' + relativeDays_(days) + ')', '<i>Set by the school · ID ' + item.id + '</i>'].join('\n');
}

// One live message per official deadline: each reminder replaces the previous one.
function postDeadlineNote_(db, item, now, kind, background = false) {
  const key = 'note:' + item.id + ':' + kind;
  if (db.get('ScheduledJobs', key)) return;
  removeMessage_(db, item.chat, item.note);
  db.put('Deadlines', item.id, {...item, noteJob:key, note:''});
  const group = db.get('Settings', 'group:' + item.chat) || {};
  enqueue_(db, key, item.chat, deadlineNoteText_(item, localDate_(now), kind), {background,
    thread:group.deadlineThread !== undefined ? group.deadlineThread : group.thread,
    effect:{type:'slot', table:'Deadlines', key:item.id, field:'note'}, params:{parse_mode:'HTML'}});
}

function cardMessage_(db, task, now) {
  const today = localDate_(now);
  const open = task.status === 'open';
  const status = task.status === 'completed' ? '✅ Complete (' + showDate_(localDate_(task.closedAt)) + ')' :
    task.status === 'cancelled' ? 'Cancelled' :
    task.check === 'waiting' ? '🔔 Check-in: tap Done or Not done' :
    task.check === 'remark' ? '❌ Not done — reply to the bot with a quick progress note' :
    task.check === 'answered' ? '❌ Not done — “' + escapeHtml_(shorten_(task.remark || '', 200)) + '”' :
    '⏳ In progress';
  const late = open && task.due < today ? ' ⚠️ overdue' : '';
  const lines = [
    (task.check === 'waiting' && open ? '🔔 <b>Weekly check-in</b>\n' :
      open && task.due === today ? '⏰ <b>Due today</b>\n' : '') + '<b>Task:</b>',
    escapeHtml_(task.description),
    '<b>Assigned:</b>',
    who_(db, task.chat, task.owner),
    '<b>Due:</b>',
    showDate_(task.due) + late + (task.carried ? ' (carried over)' : ''),
    '<b>Status:</b>',
    status,
  ];
  if (task.status === 'completed') {
    const remaining = openTasks_(db, task.chat).filter(other => other.owner === task.owner && other.id !== task.id);
    lines.push('', '<i>' + label_(db, task.chat, task.owner) + ': ' + (remaining.length ?
      remaining.length + ' task' + (remaining.length === 1 ? '' : 's') + ' left · next: ' +
      escapeHtml_(shorten_(remaining[0].description, 60)) + ' (' + showDate_(remaining[0].due) + ')' :
      'all tasks done 🎉') + '</i>');
  }
  lines.push('<code>' + task.id + '</code>');
  const callback = 'c:' + task.id + ':' + task.version + ':';
  return {text:lines.join('\n'), markup:buttons_(open ?
    [[['✅ Done', callback + 'y'], ['❌ Not done', callback + 'n']]] : [])};
}

// Keeps exactly one card per task: the previous card is removed when a fresh one is posted.
function postCard_(db, task, now, {ping = false, background = false} = {}) {
  const revision = (task.cardRevision || 0) + 1;
  const key = 'card:' + task.id + ':' + revision;
  removeMessage_(db, task.chat, task.card);
  const updated = {...task, cardRevision:revision, cardJob:key, card:''};
  db.put('Tasks', task.id, updated);
  const {text, markup} = cardMessage_(db, updated, now);
  enqueue_(db, key, task.chat, text, {background,
    effect:{type:'slot', table:'Tasks', key:task.id, field:'card'},
    params:{parse_mode:'HTML', reply_markup:markup, disable_notification:!ping}});
}

function editCard_(db, task, event) {
  if (!task.card) return;
  enqueue_(db, 'edit:' + task.id + ':' + task.card + ':' + event.id, task.chat, ' ', {
    method:'editMessageText', effect:{type:'cardEdit', task:task.id},
    params:{message_id:Number(task.card), parse_mode:'HTML'}});
}

function taskButton_(db, event, key, at) {
  const [, taskId, version, choice] = event.text.split(':');
  const task = taskById_(db, event.chat, taskId || '');
  if (!task || String(task.version) !== version || task.card !== event.message) {
    return 'This card is out of date. Use /mine to see your tasks.';
  }
  if (task.status !== 'open') return 'This task is already closed.';
  if (task.owner !== event.user) {
    return 'Only ' + (db.get('Members', event.chat + ':' + task.owner)?.name || 'the assignee') + ' can update this task.';
  }
  const week = weekOf_(localDate_(at));
  if (choice === 'y') {
    completeTask_(db, event, task, at);
    return 'Marked complete ✅';
  }
  if (choice === 'n') {
    const waiting = {...task, check:'remark', lastEvent:event.id};
    db.put('Tasks', task.id, waiting);
    recordCheckin_(db, waiting, week, 'remark', event.id);
    editCard_(db, waiting, event);
    closePrompt_(db, event.chat, key, '');
    db.put('ConversationStates', key, {type:'progress', task:task.id, version:task.version,
      promptKey:'reply:' + event.id, prompt:'', expires:at + 3 * DAY});
    reply_(db, event, who_(db, event.chat, event.user) + ', what’s the progress on “' +
      escapeHtml_(shorten_(task.description, 80)) + '”? <b>Reply to this message</b> with a short note.',
      {ttl:0, effect:{type:'prompt', key}, params:{disable_notification:false,
        reply_markup:{force_reply:true, selective:true}}});
    return 'Reply to the bot’s message with a short progress note.';
  }
}

// /edit T3 new wording | 18/12  ·  /edit T3 new wording  ·  /edit T3 | 18/12
function editTask_(db, event, admin, at, fail) {
  const match = event.args.match(/^(\S+)\s*([\s\S]*)$/);
  const task = match && taskById_(db, event.chat, match[1]);
  if (!task || task.status !== 'open') return fail('No open task with that ID. Use <code>/edit T3 new wording | 18/12</code>; IDs are in /mine.');
  if (task.owner !== event.user && !admin) return fail('Only the task owner or an admin can edit it.');
  const [description, dueText, ...extra] = match[2].split('|').map(part => part.trim());
  if (extra.length || (!description && !dueText)) {
    return fail('Use <code>/edit ' + task.id + ' new wording</code>, <code>/edit ' + task.id + ' | 18/12</code> or both.');
  }
  if (description.length > 300) return fail('Keep the task to one line under 300 characters.');
  const today = localDate_(at);
  const due = dueText ? parseDate_(dueText, today) : task.due;
  if (!due) return fail('I couldn’t read that date. Use a format like 18/12.');
  if (dueText && due < today) return fail('That due date has already passed.');
  audit_(db, event, 'edit', task.id, at);
  const updated = {...task, description:description || task.description, due, lastEvent:event.id};
  db.put('Tasks', task.id, updated);
  editCard_(db, updated, event);
  refreshDashboard_(db, event.chat, at);
}

function completeTask_(db, event, task, at) {
  const key = event.chat + ':' + event.user;
  db.put('ProgressHistory', event.id + ':' + task.id, {chat:event.chat, task:task.id, user:event.user, at,
    remark:'Task completed.'});
  audit_(db, event, 'complete', task.id, at);
  const done = {...task, status:'completed', closedAt:at, check:'completed', lastEvent:event.id};
  db.put('Tasks', task.id, done);
  recordCheckin_(db, done, weekOf_(localDate_(at)), 'completed', event.id);
  closePrompt_(db, event.chat, key, task.id);
  editCard_(db, done, event);
  removeMessage_(db, event.chat, task.card, CLEANUP_AFTER);
  refreshDashboard_(db, event.chat, at);
}

// /done T2 (or /done T2 T4): finish tasks in any order without scrolling to their cards.
function doneCommand_(db, event, at, fail) {
  const ids = event.args.split(/[\s,]+/).filter(Boolean);
  if (!ids.length) return fail('Say which task, e.g. <code>/done T2</code>. Your task IDs are in /mine.');
  const tasks = [];
  for (const id of ids) {
    const task = taskById_(db, event.chat, id);
    if (!task || task.status !== 'open') return fail('No open task ' + escapeHtml_(id.toUpperCase()) + '. See /mine.');
    if (task.owner !== event.user) return fail(escapeHtml_(task.id) + ' is assigned to ' +
      label_(db, event.chat, task.owner) + '. Only they can mark it done.');
    tasks.push(task);
  }
  for (const task of tasks) completeTask_(db, event, task, at);
  const left = openTasks_(db, event.chat).filter(task => task.owner === event.user);
  reply_(db, event, '✅ ' + tasks.map(task => '<code>' + task.id + '</code> ' +
    escapeHtml_(shorten_(task.description, 50))).join(', ') + ' done. ' + (left.length ?
    left.length + ' left · next: <code>' + left[0].id + '</code> ' + escapeHtml_(shorten_(left[0].description, 50)) :
    'All your tasks are done 🎉'));
}

function recordCheckin_(db, task, week, status, response) {
  const id = task.id + ':' + task.version + ':' + week;
  db.put('Checkins', id, {...db.get('Checkins', id), task:task.id, version:task.version,
    owner:task.owner, chat:task.chat, week, status, response, at:Date.now()});
}

// Removes the bot's progress prompt once it is answered or no longer needed.
function closePrompt_(db, chat, key, taskId) {
  const state = db.get('ConversationStates', key);
  if (!state || state.expires === 0 || (taskId && state.task !== taskId)) return;
  removeMessage_(db, chat, state.prompt);
  db.put('ConversationStates', key, {expires:0});
}

function saveProgress_(db, event, key, state, at, fail) {
  const task = taskById_(db, event.chat, state.task);
  if (!task || task.owner !== event.user || task.status !== 'open' || task.version !== state.version) {
    closePrompt_(db, event.chat, key, '');
    return fail('That task has changed. Use /mine to see your current tasks.');
  }
  const remark = event.text.trim();
  if (!remark || remark.length > 500) return fail('Please keep the progress note under 500 characters and reply to the bot’s message again.');
  db.put('ProgressHistory', event.id, {chat:event.chat, task:task.id, user:event.user, at, remark});
  const nextDue = defaultDue_(at, schedule_(db, event.chat).check);
  const carry = task.due < nextDue && task.due <= localDate_(at + 2 * DAY);
  const answered = {...task, check:'answered', remark, lastEvent:event.id,
    ...(carry ? {due:nextDue, carried:(task.carried || 0) + 1} : {})};
  db.put('Tasks', task.id, answered);
  recordCheckin_(db, answered, weekOf_(localDate_(at)), 'answered', event.id);
  closePrompt_(db, event.chat, key, '');
  editCard_(db, answered, event);
  refreshDashboard_(db, event.chat, at);
}

function topicsOf_(group) {
  return group?.threads || [group?.thread || null];
}

function topicEnabled_(group, thread) {
  return topicsOf_(group).includes(thread || null);
}

function topicName_(thread) {
  return thread ? 'this topic' : 'the General chat';
}

function toggleTopic_(db, event) {
  const key = 'group:' + event.chat;
  const group = db.get('Settings', key) || {active:true};
  const here = event.thread || null;
  const topics = topicsOf_(group).filter(thread => thread !== here);
  if (event.command === 'enable') topics.push(here);
  if (event.command === 'disable' && (group.thread || null) === here) {
    event.keep = true;
    return reply_(db, event, 'This is the bot’s home topic. Run /setup in another topic first to move it.');
  }
  db.put('Settings', key, {...group, threads:topics});
  reply_(db, event, (event.command === 'enable' ? '✅ Commands now work in ' : '🔕 Commands are now ignored in ') +
    topicName_(here) + '. Active in ' + topics.length + ' topic' + (topics.length === 1 ? '' : 's') + '.');
}

function setupReport_(db, event) {
  const rights = event.rights;
  const groupKey = 'group:' + event.chat;
  const group = db.get('Settings', groupKey) || {};
  const here = event.thread || null;
  const topics = [...new Set([...(group.threads || (group.thread !== undefined ? [group.thread || null] : [])), here])];
  if (event.command === 'identify' || event.args.toLowerCase() !== 'deadlines') {
    db.put('Settings', groupKey, {...group, active:true, thread:here, threads:topics});
  } else {
    db.put('Settings', groupKey, {...group, active:true, deadlineThread:here, threads:topics});
    return reply_(db, event, '🎓 Official deadline reminders will be posted in ' + topicName_(here) + '.');
  }
  if (event.command === 'identify') return;
  const tick = ok => ok ? '✅' : '❌';
  const lines = ['⚙️ <b>Setup</b>',
    tick(true) + ' ' + (here ? 'This topic' : 'This chat') + ' is now the bot’s home: task cards, check-ins and the board go here. Group ID <code>' + event.chat + '</code>',
    tick(true) + ' Taking commands in ' + topics.length + ' topic' + (topics.length === 1 ? '' : 's') +
      '. Use /enable or /disable in a topic to change that.'];
  if (rights) {
    lines.push(tick(rights.admin) + ' Bot is an admin',
      tick(rights.delete) + ' Delete Messages permission' + (rights.delete ? '' : ' — needed to keep the chat clean'),
      tick(rights.pin) + ' Pin Messages permission' + (rights.pin ? '' : ' — needed for the board'));
    if (!rights.admin || !rights.delete || !rights.pin) {
      lines.push('', 'Open group settings → Administrators → add the bot with Delete Messages and Pin Messages, then send /setup again.');
    }
  }
  lines.push('', 'Next: everyone sends <code>/task what you are doing</code>. Anyone can add school dates with <code>/deadline 18/12 Final report</code>.');
  reply_(db, event, lines.join('\n'), {ttl:LONG_TTL});
  postManual_(db, event.chat, Date.now());
  refreshDashboard_(db, event.chat, Date.now(), event.id);
}

function manualText_(db, chat) {
  const schedule = schedule_(db, chat);
  return ['📖 <b>How to use this bot</b>',
    '',
    '<b>1. Start of the week</b> — post what you are working on:',
    '<code>/task making dashboard</code>',
    'It is due on ' + showTime_(schedule.check).split(' ')[0] + ' by default. Pick a date with <code>/task making dashboard | 18/12</code> — you get tagged at 9 AM that day.',
    'You get a task card showing Task, Assigned, Due and Status.',
    '',
    '<b>2. ' + showTime_(schedule.check) + '</b> — your cards are re-posted and you are tagged.',
    '✅ <b>Done</b> marks the card Complete and shows what you have left.',
    '❌ <b>Not done</b> asks for a short note — reply to the bot’s message. The task moves to next week.',
    'Only the person assigned can tap the buttons.',
    '',
    '<b>3. School deadlines</b> 🎓 are separate from our own weekly tasks. The bot reminds everyone ' +
      schedule.deadlines.join(', ') + ' days before.',
    '',
    '<b>Commands</b>',
    '/task — add a task for yourself',
    '/mine — your open tasks and their IDs',
    '/done T2 — mark a task done, in any order',
    '/tasks — everyone’s open tasks',
    '/edit T3 new wording | 18/12 — change a task (either part)',
    '/cancel T3 — remove one of your tasks',
    '/deadline 18/12 Final report — add a school deadline',
    '/deadlines — official school deadlines',
    '/help — full command list',
    '',
    '<b>Admins</b>: <code>/task @name …</code>, /assign, /deldeadline (any), /schedule, /board, /enable, /disable, /setup.',
    '',
    '<i>Your commands and replies disappear once they are saved, to keep the chat clean. The pinned board shows everything that is still open.</i>',
  ].join('\n');
}

// One pinned manual per group; posting a new one removes the old one.
function postManual_(db, chat, now) {
  const key = 'manual:' + chat;
  const record = db.get('Settings', key) || {};
  const job = key + ':' + ((record.revision || 0) + 1);
  removeMessage_(db, chat, record.message);
  db.put('Settings', key, {revision:(record.revision || 0) + 1, messageJob:job, message:''});
  enqueue_(db, job, chat, manualText_(db, chat), {params:{parse_mode:'HTML', disable_notification:true},
    effect:{type:'slot', table:'Settings', key, field:'message', pin:true}});
}

// ---- Scheduler.js ----
function configureSchedule_(db, event, fail) {
  const key = 'schedule:' + event.chat;
  const schedule = schedule_(db, event.chat);
  const [slot, value, ...extra] = event.args.toLowerCase().split(/\s+/);
  if (!slot) return reply_(db, event, ['<b>Schedule</b> (Singapore time)',
    'Start-of-week prompt: ' + showTime_(schedule.plan) + ' · <code>plan</code>',
    'Weekly check-in: ' + showTime_(schedule.check) + ' · <code>check</code>',
    'Reminder if unanswered: ' + showTime_(schedule.follow) + ' · <code>follow</code>',
    'School deadline reminders: ' + schedule.deadlines.join(', ') + ' days before, at ' + DEADLINE_TIME + ' · <code>deadlines</code>',
    'Change with e.g. <code>/schedule check fri@18:00</code> or <code>/schedule deadlines 7,3,1,0</code>.'].join('\n'),
    {ttl:LONG_TTL});
  if (extra.length || !Object.hasOwn(SCHEDULE, slot) || !value ||
      (slot === 'deadlines' ? !/^(?:[0-9]|[12]\d|30)(?:,(?:[0-9]|[12]\d|30)){0,5}$/.test(value)
        : !/^(mon|tue|wed|thu|fri|sat|sun)@(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))) {
    return fail('Send /schedule to see valid options.');
  }
  schedule[slot] = slot === 'deadlines' ? [...new Set(value.split(',').map(Number))] : value;
  const dayOrder = ['mon','tue','wed','thu','fri','sat','sun'];
  const slotOrder = setting => dayOrder.indexOf(setting.slice(0,3)) + setting.slice(4);
  if (slotOrder(schedule.follow) <= slotOrder(schedule.check)) {
    return fail('The reminder must come after the check-in within the same Monday–Sunday week.');
  }
  audit_(db, event, 'schedule', slot, Date.now());
  db.put('Settings', key, schedule);
  reply_(db, event, 'Schedule saved.');
}

function tickGroup_(db, chat, now) {
  const today = localDate_(now);
  const week = weekOf_(today);
  const schedule = schedule_(db, chat);
  for (const slot of ['plan','check','follow']) {
    const key = 'weekly:' + chat + ':' + slot + ':' + week;
    if (!dueSlot_(now, schedule[slot]) || db.get('ScheduledJobs', key)) continue;
    db.put('ScheduledJobs', key, {kind:'schedule', state:'sent', at:now});
    if (slot === 'plan') postPlan_(db, chat, now, key);
    for (const task of openTasks_(db, chat)) {
      if (slot === 'check') {
        const waiting = {...task, check:'waiting'};
        db.put('Tasks', task.id, waiting);
        recordCheckin_(db, waiting, week, 'waiting', '');
        postCard_(db, waiting, now, {ping:true, background:true});
      }
      // Only cards nobody has answered this week are re-posted as a reminder.
      if (slot === 'follow' && task.check === 'waiting') {
        postCard_(db, task, now, {ping:true, background:true});
      }
    }
  }
  if (Utilities.formatDate(new Date(now), ZONE, 'HH:mm') >= DEADLINE_TIME) {
    for (const [, item] of db.all('Deadlines')) {
      if (item.chat !== chat || item.status !== 'active') continue;
      const days = deadlineDays_(item.date, today);
      if (days < 0) db.put('Deadlines', item.id, {...item, status:'past'});
      else if (schedule.deadlines.includes(days)) postDeadlineNote_(db, item, now, 'd' + days, true);
    }
  }
  // Team tasks with their own due date: ping the owner at DEADLINE_TIME on that day.
  // Tasks due on the check-in day are covered by the check-in itself.
  if (Utilities.formatDate(new Date(now), ZONE, 'HH:mm') >= DEADLINE_TIME &&
      DAYS[new Date(today).getUTCDay()] !== schedule.check.slice(0, 3)) {
    for (const task of openTasks_(db, chat)) {
      const key = 'due:' + task.id + ':' + task.due;
      if (task.due !== today || db.get('ScheduledJobs', key)) continue;
      db.put('ScheduledJobs', key, {kind:'schedule', state:'sent', at:now});
      postCard_(db, task, now, {ping:true, background:true});
    }
  }
  for (const [key, state] of db.all('ConversationStates')) {
    if (state.expires && state.expires <= now && key.startsWith(chat + ':')) closePrompt_(db, chat, key, '');
  }
  refreshDashboard_(db, chat, now);
}

// Start of week: one message (the previous one is removed) asking everyone to post their tasks.
function postPlan_(db, chat, now, key) {
  const today = localDate_(now);
  const schedule = schedule_(db, chat);
  const lastWeek = Date.parse(addDays_(weekOf_(today), -7) + 'T00:00:00+08:00');
  const tasks = groupTasks_(db, chat);
  const done = tasks.filter(task => task.status === 'completed' && task.closedAt >= lastWeek).length;
  const open = tasks.filter(task => task.status === 'open');
  const busy = new Set(open.map(task => task.owner));
  const idle = groupMembers_(db, chat).filter(member => !busy.has(member.user));
  const next = officialDeadlines_(db, chat, today)[0];
  const lines = ['🗓 <b>New week — ' + showDate_(weekOf_(today)) + '</b>',
    'Last week: ' + done + ' done ✅ · ' + open.length + ' still open',
    '',
    'What are you working on? Send <code>/task what you are doing</code>.',
    'It’s due <b>' + showDate_(defaultDue_(now, schedule.check)) + '</b> and you’ll get a check-in ' +
      showTime_(schedule.check) + '.'];
  if (next) lines.push('', '🎓 Next school deadline: ' + escapeHtml_(next.title) + ' — ' + showDate_(next.date) +
    ' (' + relativeDays_(deadlineDays_(next.date, today)) + ')');
  if (idle.length) lines.push('', 'No task yet: ' + idle.map(member => who_(db, chat, member.user)).join(' '));
  const record = db.get('Settings', 'plan:' + chat) || {};
  removeMessage_(db, chat, record.message);
  db.put('Settings', 'plan:' + chat, {messageJob:key + ':post', message:''});
  enqueue_(db, key + ':post', chat, lines.join('\n'), {background:true, params:{parse_mode:'HTML'},
    effect:{type:'slot', table:'Settings', key:'plan:' + chat, field:'message'}});
}

function dashboardText_(db, chat, now) {
  const today = localDate_(now);
  const schedule = schedule_(db, chat);
  const deadlines = officialDeadlines_(db, chat, today);
  const open = openTasks_(db, chat);
  const weekStart = Date.parse(weekOf_(today) + 'T00:00:00+08:00');
  const doneThisWeek = groupTasks_(db, chat).filter(task => task.status === 'completed' && task.closedAt >= weekStart);
  const lines = ['📋 <b>Capstone board</b>', '', '🎓 <b>School deadlines</b>',
    ...(deadlines.length ? deadlines.slice(0, 6).map(item => '• ' + showDate_(item.date) + ' — ' +
      escapeHtml_(shorten_(item.title, 60)) + ' (' + relativeDays_(deadlineDays_(item.date, today)) + ')') :
      ['None yet. Add one: <code>/deadline 18/12 Final report</code>']),
    '', '👥 <b>Team tasks</b> · check-in ' + showTime_(schedule.check),
    ...(open.length ? open.slice(0, 15).map(task => '• ' + label_(db, chat, task.owner) + ' — ' +
      escapeHtml_(shorten_(task.description, 60)) + ' · ' + showDate_(task.due) +
      (task.due < today ? ' ⚠️' : '') + (task.check === 'answered' || task.check === 'remark' ? ' ❌' : '')) :
      ['Nothing open. Add one: <code>/task what you are doing</code>']),
    ...(open.length > 15 ? ['…and ' + (open.length - 15) + ' more (/tasks)'] : []),
    '', '✅ Done this week: ' + doneThisWeek.length];
  return lines.join('\n').slice(0, 3800);
}

function refreshDashboard_(db, chat, now, reset) {
  const text = dashboardText_(db, chat, now);
  const key = 'dashboard:' + chat;
  const state = db.get('Settings', key);
  if (reset || !state) {
    const operation = key + ':' + (reset || 'initial');
    if (reset && state?.message) removeMessage_(db, chat, state.message);
    enqueue_(db, operation, chat, text, {background:!reset, effect:{type:'dashboard'},
      params:{parse_mode:'HTML', disable_notification:true}});
    db.put('Settings', key, {pending:operation});
  } else if (state.message && state.text !== text) {
    const pending = state.pending && db.get('ScheduledJobs', state.pending);
    if (pending && ['pending','sending'].includes(pending.state)) return;
    const job = key + ':edit:' + (state.revision || 0) + ':' + now;
    enqueue_(db, job, chat, text, {background:true, method:'editMessageText',
      params:{message_id:Number(state.message), parse_mode:'HTML'}, effect:{type:'dashboardEdit', key}});
    db.put('Settings', key, {...state, pending:job, revision:(state.revision || 0) + 1});
  }
}

function quotaReport_(db, now) {
  const meter = db.get('Settings','meter:' + localDate_(now)) || {fetch:0,runtime:0};
  const jobs = db.all('ScheduledJobs').filter(([, job]) => job.kind === 'outbox');
  // Counts every queued job, including scheduled clean-ups that are not due yet.
  const count = state => jobs.filter(([, job]) => job.state === state).length;
  return 'Today: ' + meter.fetch + '/' + FETCH_BUDGET + ' tracked Telegram requests · ' +
    Math.ceil(meter.runtime / 60000) + ' tracked trigger minutes.\n' +
    'Queue: ' + count('pending') + ' pending · ' + count('failed') + ' failed · ' +
    count('uncertain') + ' uncertain. Background limits: ' + BACKGROUND_BUDGET + ' calls and 55 min.';
}

function schedulerTick_() {
  const start = Date.now();
  const config = settings_();
  const chat = config.GROUP_ID;
  const meterKey = 'meter:' + localDate_(start);
  const active = locked_(() => {
    const db = database_(config);
    const meter = db.get('Settings', meterKey);
    if (!db.get('Settings', 'group:' + chat)?.active || (meter?.runtime || 0) >= 3600000) return false;
    recoverEvents_(db, config);
    if (config.POLLING === 'true') pollUpdates_(db, config);
    if ((meter?.runtime || 0) < 3300000 && (meter?.fetch || 0) < BACKGROUND_BUDGET) {
      tickGroup_(db, chat, start);
      if (db.get('Settings','lastPrune') !== localDate_(start)) {
        db.prune('ProcessedUpdates', row => row.state === 'done' && row.at < start - 7 * DAY);
        db.prune('ScheduledJobs', row => row.at < start - 35 * DAY &&
          !['pending','sending'].includes(row.state));
        db.prune('Settings', row => row.date && row.date < localDate_(start - 8 * DAY));
        db.put('Settings','lastPrune', localDate_(start));
      }
    }
    return true;
  });
  if (!active) return;
  try {
    for (let i = 0; i < 5 && Date.now() - start < 22000; i++) {
      const attempted = locked_(() => deliver_(database_(config), config, 1));
      if (!attempted || i === 4) break;
      Utilities.sleep(CHAT_INTERVAL);
    }
  } finally {
    locked_(() => {
      const db = database_(config);
      const meter = db.get('Settings', meterKey) || {fetch:0, runtime:0};
      db.put('Settings', meterKey, {...meter, date:localDate_(start), runtime:meter.runtime + Date.now() - start});
    });
  }
}

// ---- Entry.js ----
function requireOwner_() {
  const config = settings_();
  const email = Session.getActiveUser().getEmail();
  if (!email || email.toLowerCase() !== (config.OWNER_EMAIL || '').toLowerCase()) {
    throw new Error('Run this in the Apps Script editor as the configured OWNER_EMAIL.');
  }
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);
  return config;
}

function inspectGroupSetup() {
  const config = requireOwner_();
  if (!/^\d+:[\w-]+$/.test(config.BOT_TOKEN || '') || !/^[\w]+$/.test(config.BOT_USERNAME || '')) {
    throw new Error('Set BOT_TOKEN and BOT_USERNAME in Script properties. Use the username without @.');
  }
  const result = telegram_(config, 'getUpdates', {limit:50, timeout:0, allowed_updates:['message']});
  if (result.code === 0) throw new Error('Apps Script could not reach Telegram. Confirm the external-request permission and retry.');
  if (result.code === 401 || result.code === 404) throw new Error('Telegram rejected BOT_TOKEN. Check the current token in BotFather.');
  if (result.code === 409) throw new Error('Telegram update polling conflicts with an active webhook or another polling client.');
  if (!result.ok) throw new Error('Cannot read setup commands. Telegram HTTP status: ' + result.code + '.');
  const ids = result.result.map(update => update.message).filter(message =>
    ['group','supergroup'].includes(message?.chat?.type) && !message.sender_chat &&
    message.from && message.text?.toLowerCase() === '/identify@' + config.BOT_USERNAME.toLowerCase());
  for (const message of ids) console.log(JSON.stringify({
    group: String(message.chat.id), user:String(message.from.id)}));
  if (!ids.length) console.log('No matching setup command. Send /identify@' + config.BOT_USERNAME + ' in the desired group and run this again.');
}

function initialize() {
  const config = requireOwner_();
  if (!/^\d+:[\w-]+$/.test(config.BOT_TOKEN || '') ||
      !/^[\w-]{40,}$/.test(config.WEBHOOK_SECRET || '') ||
      !/^-\d+$/.test(config.GROUP_ID || '') || !/^\d+$/.test(config.ADMIN_ID || '') ||
      !config.SHEET_ID) throw new Error('Set BOT_TOKEN, WEBHOOK_SECRET, GROUP_ID, ADMIN_ID and SHEET_ID.');
  locked_(() => {
    const sheet = SpreadsheetApp.openById(config.SHEET_ID);
    for (const name of TABLES) {
      const tab = sheet.getSheetByName(name) || sheet.insertSheet(name);
      if (tab.getLastRow() === 0) {
        tab.getRange(1, 1, 1, 2).setValues([['Key','Record (JSON)']]);
        tab.setFrozenRows(1);
      }
    }
    const db = new Store(sheet);
    if (!db.get('Settings', 'group:' + config.GROUP_ID)) {
      db.put('Settings', 'group:' + config.GROUP_ID, {active:true});
    }
    const key = config.GROUP_ID + ':' + config.ADMIN_ID;
    const admin = db.get('Members', key);
    db.put('Members', key, {chat:config.GROUP_ID, user:config.ADMIN_ID,
      role:'admin', name:admin?.name || 'Project administrator'});
    for (const trigger of ScriptApp.getProjectTriggers()) {
      if (trigger.getHandlerFunction() === 'schedulerTick_') ScriptApp.deleteTrigger(trigger);
    }
    ScriptApp.newTrigger('schedulerTick_').timeBased().everyMinutes(5).create();
  });
}

function registerWebhook() {
  const config = requireOwner_();
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(config.WEB_APP_URL || '')) {
    throw new Error('Set WEB_APP_URL to the deployed /exec URL.');
  }
  const identity = telegram_(config, 'getMe', {});
  if (!identity.ok || identity.result.username.toLowerCase() !== (config.BOT_USERNAME || '').toLowerCase()) {
    throw new Error('BOT_USERNAME must match the BotFather username without @.');
  }
  const result = telegram_(config, 'setWebhook', {url:config.WEB_APP_URL + '?hook=' +
    encodeURIComponent(config.WEBHOOK_SECRET), allowed_updates:['message','callback_query'],
    max_connections:1, drop_pending_updates:false});
  if (!result.ok) throw new Error('Webhook registration failed (' + result.code + ').');
  PropertiesService.getScriptProperties().deleteProperty('POLLING');
}

function webhookHealth() {
  const result = telegram_(requireOwner_(), 'getWebhookInfo', {});
  if (!result.ok) throw new Error('Webhook health unavailable (' + result.code + ').');
  console.log(JSON.stringify({registered:!!result.result.url,
    pending:result.result.pending_update_count, lastErrorAt:result.result.last_error_date,
    lastErrorStatus:String(result.result.last_error_message || '').match(/\b[345]\d{2}\b/)?.[0]}));
}

function beginGroupSwitch() {
  const config = requireOwner_();
  locked_(() => {
    const result = telegram_(config, 'deleteWebhook', {drop_pending_updates:false});
    if (!result.ok) throw new Error('Could not pause webhook delivery (' + result.code + ').');
    PropertiesService.getScriptProperties().deleteProperty('POLLING');
  });
}

function usePolling() {
  const result = telegram_(requireOwner_(), 'deleteWebhook', {drop_pending_updates:false});
  if (!result.ok) throw new Error('Could not disable webhook (' + result.code + ').');
  PropertiesService.getScriptProperties().setProperty('POLLING', 'true');
}

function doPost(e) {
  const config = settings_();
  const response = () => HtmlService.createHtmlOutput('OK');
  if (config.POLLING === 'true' || !config.WEBHOOK_SECRET ||
      e?.parameters?.hook?.length !== 1 || e.parameter.hook !== config.WEBHOOK_SECRET ||
      !e.postData?.contents || e.postData.contents.length > 65536) return response();
  let update;
  try { update = JSON.parse(e.postData.contents); } catch (_) { return response(); }
  const event = normalizeEvent_(update, config);
  if (!event) return response();
  locked_(() => {
    const db = database_(config);
    if (event.migrateTo) {
      migrateGroup_(db, config, event.chat, event.migrateTo);
    } else {
      if (event.command === 'setup') claimGroup_(db, config, event);
      recoverEvents_(db, config);
      acceptEvent_(db, config, event);
    }
    deliver_(db, config, 3);
  });
  return response();
}

// /setup from the configured admin moves the bot to the group (or topic) it is sent in.
// No editor steps are needed: the webhook is not tied to a group.
function claimGroup_(db, config, event) {
  if (event.user !== config.ADMIN_ID) return;
  if (event.chat !== config.GROUP_ID) {
    const previous = config.GROUP_ID;
    PropertiesService.getScriptProperties().setProperty('GROUP_ID', event.chat);
    config.GROUP_ID = event.chat;
    if (previous) {
      const old = db.get('Settings', 'group:' + previous);
      if (old) db.put('Settings', 'group:' + previous, {...old, active:false});
    }
    audit_(db, event, 'setup', previous || '', Date.now());
  }
  // Topic choices are made by the /setup handler; a fresh group starts with none.
  db.put('Settings', 'group:' + event.chat, {...db.get('Settings', 'group:' + event.chat), active:true});
  const key = event.chat + ':' + event.user;
  db.put('Members', key, {...db.get('Members', key), chat:event.chat, user:event.user, role:'admin',
    name:event.name || 'Project administrator', username:event.username || ''});
  event.rights = botRights_(config, event.chat);
  setCommandMenu_(config, event.chat);
}

// The menu Telegram shows when someone types "/". Admins see the admin commands too.
const MEMBER_MENU = [['task','Add what you are working on'], ['mine','Your open tasks and their IDs'],
  ['done','Mark a task done, e.g. /done T2'],
  ['edit','Change a task: /edit T3 new wording | 18/12'],
  ['tasks','Everyone’s open tasks'], ['cancel','Remove one of your tasks (e.g. /cancel T3)'],
  ['deadlines','Official school deadlines'],
  ['deadline','Add a school deadline (/deadline 18/12 Title)'], ['deldeadline','Remove a deadline you added'], ['help','How to use the bot']];
const ADMIN_MENU = [['assign','Hand a task to someone (/assign T3 @name)'],
  ['schedule','Check-in and reminder times'], ['board','Refresh the pinned board'],
  ['manual','Re-post the pinned manual'], ['enable','Use the bot in this topic'],
  ['disable','Stop using the bot in this topic'], ['setup','Make this the bot’s home and check permissions']];

function setCommandMenu_(config, chat) {
  const list = items => items.map(([command, description]) => ({command, description}));
  telegram_(config, 'setMyCommands', {commands:list(MEMBER_MENU), scope:{type:'chat', chat_id:Number(chat)}});
  telegram_(config, 'setMyCommands', {commands:list([...MEMBER_MENU, ...ADMIN_MENU]),
    scope:{type:'chat_administrators', chat_id:Number(chat)}});
}

function botRights_(config, chat) {
  const botId = String(config.BOT_TOKEN || '').split(':')[0];
  const result = telegram_(config, 'getChatMember', {chat_id:chat, user_id:Number(botId)});
  const member = result.ok ? result.result : {};
  const admin = member.status === 'administrator';
  return {admin, delete:admin && !!member.can_delete_messages, pin:admin && !!member.can_pin_messages};
}

// Telegram gives a group a new ID when it becomes a supergroup. Follow it automatically.
function migrateGroup_(db, config, from, to) {
  if (from !== config.GROUP_ID || !/^-\d+$/.test(to)) return;
  PropertiesService.getScriptProperties().setProperty('GROUP_ID', to);
  config.GROUP_ID = to;
  for (const [, member] of db.all('Members')) {
    if (member.chat === from) db.put('Members', to + ':' + member.user, {...member, chat:to});
  }
  for (const [, task] of db.all('Tasks')) {
    if (task.chat === from) db.put('Tasks', task.id, {...task, chat:to, card:'', cardJob:''});
  }
  for (const [, item] of db.all('Deadlines')) {
    if (item.chat === from) db.put('Deadlines', item.id, {...item, chat:to, note:'', noteJob:''});
  }
  for (const name of ['schedule']) {
    const value = db.get('Settings', name + ':' + from);
    if (value) db.put('Settings', name + ':' + to, value);
  }
  db.put('Settings', 'group:' + from, {...db.get('Settings', 'group:' + from), active:false});
  db.put('Settings', 'group:' + to, {active:true, thread:null});
  refreshDashboard_(db, to, Date.now(), 'migrate');
}

// Editor helper: one log line with everything needed to confirm the bot is live.
function setupStatus() {
  const config = requireOwner_();
  const hook = telegram_(config, 'getWebhookInfo', {});
  const rights = config.GROUP_ID ? botRights_(config, config.GROUP_ID) : null;
  console.log(JSON.stringify({group:config.GROUP_ID, admin:config.ADMIN_ID, rights,
    webhook:!!hook.result?.url, pending:hook.result?.pending_update_count,
    lastErrorStatus:String(hook.result?.last_error_message || '').match(/\b[345]\d{2}\b/)?.[0] || null,
    triggers:ScriptApp.getProjectTriggers().map(trigger => trigger.getHandlerFunction())}));
}

function normalizeEvent_(update, config) {
  const callback = update?.callback_query;
  const message = callback?.message || update?.message;
  const from = callback?.from || message?.from;
  if (!Number.isSafeInteger(update?.update_id) || !message || !['group','supergroup'].includes(message.chat?.type)) return null;
  const chat = String(message.chat.id);
  if (message.migrate_to_chat_id && chat === config.GROUP_ID) {
    return {id:'u' + update.update_id, chat, migrateTo:String(message.migrate_to_chat_id)};
  }
  if (!from || from.is_bot || message.sender_chat) return null;
  const text = callback ? callback.data : message.text;
  if (typeof text !== 'string' || text.length > 4096) return null;
  const command = !callback && text.match(/^\/([a-z_]+)(?:@([\w]+))?(?:\s|$)/i);
  if (command && command[2] && command[2].toLowerCase() !== (config.BOT_USERNAME || '').toLowerCase()) return null;
  const name = command?.[1]?.toLowerCase();
  // Another group: only the configured admin's /setup is accepted, which moves the bot there.
  if (chat !== config.GROUP_ID && !(name === 'setup' && String(from.id) === config.ADMIN_ID)) return null;
  // In forum topics Telegram marks every message as a reply to the topic's opening message.
  // That is not a real reply, so it must not decide who a task belongs to.
  const reply = message.reply_to_message;
  const original = reply && !reply.forum_topic_created &&
    !(message.is_topic_message && reply.message_id === message.message_thread_id) ? reply : null;
  if (!callback && !command && !(original?.from?.is_bot &&
      original.from.username?.toLowerCase() === (config.BOT_USERNAME || '').toLowerCase())) return null;
  const author = original?.from && !original.from.is_bot ? original.from : null;
  return {id:'u' + update.update_id, chat, user:String(from.id),
    name:[from.first_name, from.last_name].filter(Boolean).join(' ').slice(0,100),
    username:from.username || '',
    thread:message.is_topic_message && message.message_thread_id > 1 ? message.message_thread_id : undefined,
    message:String(message.message_id), callbackId:callback?.id, text,
    command:name, args:command ? text.slice(command[0].length).trim() : '',
    source:original?.text || original?.caption || '', replyTo:String(original?.message_id || ''),
    sourceUser:author ? String(author.id) : '', sourceUsername:author?.username || '',
    sourceName:author ? [author.first_name, author.last_name].filter(Boolean).join(' ').slice(0,100) : ''};
}

function acceptEvent_(db, config, event) {
  const group = db.get('Settings', 'group:' + event.chat);
  if (!group?.active || (config.GROUP_ID && event.chat !== config.GROUP_ID)) return;
  const prior = db.get('ProcessedUpdates', event.id);
  if (prior?.state === 'done') return;
  const at = prior?.at || Date.now();
  let writes = prior?.writes;
  let notice;
  const newlyPlanned = !writes;
  if (!writes) {
    if (!botInput_(db, config, group, event)) return;
    const transaction = new EventWrites(db);
    notice = handleEvent_(transaction, event, at);
    // The input is removed only after it has been recorded. The delete job is committed in the same
    // journal entry as the record and is delivered after the Sheet write is flushed.
    if (!event.callbackId && !event.keep) {
      enqueue_(transaction, 'delete:' + event.id, event.chat, '', {method:'deleteMessage',
        params:{message_id:Number(event.message)}});
    }
    writes = [...transaction.writes.values()];
    db.put('ProcessedUpdates', event.id, {state:'pending', at, event, writes});
    SpreadsheetApp.flush();
  }
  for (const [table, key, value] of writes) db.put(table, key, value);
  SpreadsheetApp.flush();
  db.put('ProcessedUpdates', event.id, {state:'done', at});
  if (newlyPlanned) acknowledge_(config, db, event, typeof notice === 'string' ? notice : '');
}

function botInput_(db, config, group, event) {
  if (event.command === 'identify' || event.command === 'setup') return event.user === config.ADMIN_ID;
  // Topic switches work from any topic, but only for admins.
  if (event.command === 'enable' || event.command === 'disable') {
    return event.user === config.ADMIN_ID || db.get('Members', event.chat + ':' + event.user)?.role === 'admin';
  }
  // Buttons and prompt replies are tied to the bot's own messages, so they work wherever those are.
  // Commands are only taken in topics the admin has switched on.
  if (event.command && !topicEnabled_(group, event.thread)) return false;
  if (event.callbackId) return /^(?:c:|p:)/.test(event.text);
  if (event.command) return BOT_COMMANDS.has(event.command);
  const state = db.get('ConversationStates', event.chat + ':' + event.user);
  return !!state?.prompt && state.prompt === event.replyTo;
}

function recoverEvents_(db, config) {
  for (const [, record] of db.all('ProcessedUpdates')) {
    if (record.state === 'pending') acceptEvent_(db, config, record.event);
  }
}

function pollUpdates_(db, config) {
  const key = 'meter:' + localDate_(Date.now());
  const meter = db.get('Settings', key) || {fetch:0, runtime:0};
  if (meter.fetch >= FETCH_BUDGET || (db.get('Settings', 'telegramBackoff') || 0) > Date.now()) return;
  db.put('Settings', key, {...meter, fetch:meter.fetch + 1});
  const result = telegram_(config, 'getUpdates', {offset:db.get('Settings','pollOffset') || 0,
    timeout:0, limit:10, allowed_updates:['message','callback_query']});
  if (!result.ok) {
    if (result.code === 429) db.put('Settings', 'telegramBackoff',
      Date.now() + (result.parameters?.retry_after || 5) * 1000);
    return;
  }
  for (const update of result.result) {
    const event = normalizeEvent_(update, config);
    if (event) acceptEvent_(db, config, event);
    db.put('Settings','pollOffset', update.update_id + 1);
  }
}
