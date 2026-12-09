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
