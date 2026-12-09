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
