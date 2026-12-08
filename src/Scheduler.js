function listMessages_(db, key, chat, lines, background = false, thread) {
  textChunks_(lines).forEach((text, index) =>
    enqueue_(db, key + ':' + index, chat, text, {background, thread,
      params:background ? {} : {disable_notification:true}}));
}

function configureSchedule_(db, event) {
  const key = 'schedule:' + event.chat;
  const schedule = {...SCHEDULE, ...db.get('Settings', key)};
  const [slot, value, ...extra] = event.args.toLowerCase().split(/\s+/);
  if (!slot) return reply_(db, event, 'Asia/Singapore schedule\n' +
    Object.entries(schedule).map(([name, setting]) => name + ' ' + setting).join('\n') +
    '\nSet with /schedule check fri@18:00 or /schedule deadlines 3,1.');
  if (extra.length || !Object.hasOwn(SCHEDULE, slot) || !value ||
      (slot === 'deadlines' ? !/^(?:[1-9]|[12]\d|30)(?:,(?:[1-9]|[12]\d|30)){0,4}$/.test(value)
        : !/^(mon|tue|wed|thu|fri|sat|sun)@(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))) {
    return reply_(db, event, 'Use /schedule to see valid schedule commands.');
  }
  schedule[slot] = slot === 'deadlines' ? [...new Set(value.split(',').map(Number))] : value;
  const dayOrder = ['mon','tue','wed','thu','fri','sat','sun'];
  const slotOrder = setting => dayOrder.indexOf(setting.slice(0,3)) + setting.slice(4);
  if (slotOrder(schedule.follow) <= slotOrder(schedule.check)) {
    return reply_(db, event, 'The follow-up must run after the check-in in the same Monday–Sunday week.');
  }
  audit_(db, event, 'schedule', slot, Date.now());
  db.put('Settings', key, schedule);
  reply_(db, event, 'Schedule saved in Asia/Singapore time.');
}

function tickGroup_(db, chat, now) {
  const today = localDate_(now);
  const week = weekOf_(today);
  const schedule = {...SCHEDULE, ...db.get('Settings', 'schedule:' + chat)};
  const tasks = groupTasks_(db, chat);
  const open = tasks.filter(task => task.status === 'open');
  for (const slot of ['brief','check','follow','report']) {
    const key = 'weekly:' + chat + ':' + slot + ':' + week;
    if (!dueSlot_(now, schedule[slot]) || db.get('ScheduledJobs', key)) continue;
    if (slot === 'brief') listMessages_(db, key, chat, ['Weekly outstanding tasks',
      ...(open.length ? open.map(task => taskLine_(task, today)) : ['No outstanding tasks.'])], true);
    if (slot === 'check' || slot === 'follow') {
      for (const task of open) scheduleCheck_(db, task, week, slot === 'follow', now);
    }
    if (slot === 'report') weeklyReport_(db, key, chat, tasks, today, week);
    db.put('ScheduledJobs', key, {kind:'schedule', state:'sent', at:now});
  }
  for (const task of open) {
    const days = deadlineDays_(task.deadline, today);
    if (!schedule.deadlines.includes(days)) continue;
    const member = db.get('Members', chat + ':' + task.owner);
    enqueue_(db, 'deadline:' + task.id + ':' + task.version + ':' + task.deadline + ':' + days,
      chat, mention_(task.owner, member?.name || 'Assignee') + ' · ' + escapeHtml_(taskLine_(task, today)) +
      '\nDue in ' + days + (days === 1 ? ' day.' : ' days.'),
      {background:true, params:{parse_mode:'HTML'},
        effect:{type:'deadline', task:task.id, version:task.version, deadline:task.deadline}});
  }
  refreshDashboard_(db, chat, now);
}

function scheduleCheck_(db, task, week, follow, now) {
  const id = checkKey_(task, week);
  const key = (follow ? 'follow:' : 'check:') + id;
  let check = db.get('Checkins', id);
  if (!check && follow) return;
  if (!check) {
    check = {task:task.id, version:task.version, owner:task.owner, chat:task.chat,
      week, status:'waiting', at:now};
    db.put('Checkins', id, check);
  }
  if (!['waiting','remark'].includes(check.status)) return;
  const {text, markup} = checkinCard_(db, task, check, now, follow);
  enqueue_(db, key, task.chat, text, {background:true, effect:{type:'checkin', key:id, follow},
    params:{parse_mode:'HTML', reply_markup:markup}});
}

function checkinCard_(db, task, check, now, follow = false) {
  const member = db.get('Members', task.chat + ':' + task.owner);
  const callback = 'c:' + task.id + ':' + task.version + ':';
  const done = ['✅ Done',callback + 'y'];
  const notDone = ['❌ Not done',callback + 'n'];
  const status = {
    waiting:'Awaiting response',
    remark:'Not done · progress remark needed',
    answered:'Not done · progress recorded',
    completed:'Done',
  }[check.status];
  const choices = check.status === 'completed' ? [] : [[done, ...(check.status === 'answered' ? [] : [notDone])]];
  return {text:'<b>' + (follow ? 'Check-in reminder' : 'Weekly check-in') + '</b>\n' +
    escapeHtml_(taskLine_(task, localDate_(now))) + '\n' +
    '<b>Assigned to</b> ' + mention_(task.owner, member?.name || 'Assignee') + '\n' +
    '<b>Status</b> ' + status, markup:buttons_(choices)};
}

function editCheckinCards_(db, event, task, check, at) {
  for (const message of new Set([check.prompt, check.followPrompt].filter(Boolean))) {
    const {text, markup} = checkinCard_(db, task, check, at, message === check.followPrompt);
    enqueue_(db, 'check-response:' + event.id + ':' + message, task.chat, text, {
      method:'editMessageText', params:{message_id:message,parse_mode:'HTML',reply_markup:markup},
      effect:{type:'checkinEdit',key:checkKey_(task,check.week),status:check.status}});
  }
}

function weeklyReport_(db, key, chat, tasks, today, week) {
  const from = Date.parse(week + 'T00:00:00+08:00');
  const histories = new Map();
  for (const [, progress] of db.all('ProgressHistory')) {
    if (progress.chat !== chat || progress.at < from || progress.at >= from + 7 * DAY) continue;
    if (!histories.has(progress.task)) histories.set(progress.task, []);
    histories.get(progress.task).push(progress);
  }
  const lines = ['Weekly progress report · ' + week];
  for (const task of tasks) {
    const history = histories.get(task.id) || [];
    if (task.status !== 'open' && (!task.closedAt || task.closedAt < from) && !history.length) continue;
    const member = db.get('Members', chat + ':' + task.owner);
    const check = db.get('Checkins', checkKey_(task, week));
    const response = {waiting:'awaiting response', remark:'awaiting remark',
      answered:'answered', completed:'completed'}[check?.status] || 'no check-in';
    lines.push(taskLine_(task, today) + ' · ' + (member?.name || task.owner) +
      ' · ' + task.status + ' · ' + response);
    if (history.length) lines.push('  Updates recorded: ' + history.length +
      (history.some(entry => entry.blocker) ? ' · Blocker reported' : ''));
  }
  if (lines.length === 1) lines.push('No task activity.');
  listMessages_(db, key, chat, lines, true);
}

function refreshDashboard_(db, chat, now, reset) {
  const today = localDate_(now);
  const open = groupTasks_(db, chat).filter(task => task.status === 'open')
    .sort((a,b) => (a.deadline || '9999-12-31').localeCompare(b.deadline || '9999-12-31'));
  const overdue = open.filter(task => overdue_(task, today)).length;
  const lines = open.slice(0, 12).map(task => {
    const member = db.get('Members', chat + ':' + task.owner);
    return taskLine_(task, today) + ' · ' + (member?.name || task.owner).slice(0,40);
  });
  const text = ['Project dashboard', open.length + ' open · ' + overdue + ' overdue', ...lines,
    ...(open.length > lines.length ? ['More tasks are available in /mine.'] : [])].join('\n').slice(0,3500);
  const key = 'dashboard:' + chat;
  const state = db.get('Settings', key);
  if (reset || !state) {
    const operation = key + ':' + (reset || 'initial');
    enqueue_(db, operation, chat, text, {background:!reset, effect:{type:'dashboard'}});
    db.put('Settings', key, {pending:operation});
  } else if (state.message && state.text !== text) {
    const pending = state.pending && db.get('ScheduledJobs', state.pending);
    if (pending && ['pending','sending','failed','uncertain'].includes(pending.state)) return;
    const job = key + ':edit:' + (state.revision || 0) + ':' + now;
    enqueue_(db, job, chat, text, {background:true, method:'editMessageText',
      params:{message_id:state.message}, effect:{type:'dashboardEdit', key}});
    db.put('Settings', key, {...state, pending:job, revision:(state.revision || 0) + 1});
  }
}

function quotaReport_(db, now) {
  const meter = db.get('Settings','meter:' + localDate_(now)) || {fetch:0,runtime:0};
  const jobs = db.all('ScheduledJobs').filter(([, job]) => job.kind === 'outbox');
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
