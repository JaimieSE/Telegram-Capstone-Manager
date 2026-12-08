const MEMBER_HELP = [
  '<b>Your tasks</b>',
  '/join — Register with your Telegram name.',
  '/mine — Show your open tasks and their IDs.',
  '/update TASK_ID — Record progress, a blocker, or an estimated finish date.',
  '/stop — Exit the current task or progress form.',
  '/help — Show this command list.',
];
const ADMIN_HELP = [
  '',
  '<b>Manage tasks</b>',
  '/task description — Create a task assigned to you. Example: <code>/task making dashboard</code>.',
  '/task — Open the guided form. Reply to a group message with /task to turn it into a task.',
  '/members — List registered members and their Telegram IDs.',
  '/assign TASK_ID USER_ID — Assign or reassign a task.',
  '/edit TASK_ID description | category | priority | date — Edit task details. Use YYYY-MM-DD for the date.',
  '/cancel TASK_ID — Cancel an open task.',
  '/reopen TASK_ID — Reopen a completed or cancelled task.',
  '',
  '<b>Project settings</b>',
  '/dashboard — Refresh the pinned task summary. Use /dashboard reset to replace a deleted dashboard.',
  '/schedule — View the briefing, check-in, follow-up, and report times.',
  '/schedule check fri@18:00 — Set the weekly check-in to Friday at 6:00 PM.',
  '/quota — View Telegram usage and delivery status.',
  '/identify — Route scheduled notifications to the current forum topic.',
];
const BOT_COMMANDS = new Set(['start','help','join','mine','update','stop','task','members',
  'assign','edit','cancel','reopen','dashboard','schedule','quota']);

function handleEvent_(db, event, at) {
  const {chat, user, id, command, args, name} = event;
  const key = chat + ':' + user;
  const member = db.get('Members', key);
  const admin = member?.role === 'admin';
  const say = text => reply_(db, event, text);
  if (command === 'identify') {
    if (admin) {
      const groupKey = 'group:' + chat;
      db.put('Settings', groupKey, {...db.get('Settings', groupKey), thread:event.thread || null});
    }
    return;
  }
  if (command === 'help' || command === 'start') {
    return reply_(db, event, [...MEMBER_HELP, ...(admin ? ADMIN_HELP : []), '',
      '<b>Weekly check-in</b>',
      weeklyCheckTime_(db, chat) + '. Tap Done to complete a task or Not done to leave a progress remark.',
      'Processed commands and direct replies to bot prompts are cleared from this chat.'
    ].join('\n'), {params:{parse_mode:'HTML'}});
  }
  if (command === 'join') {
    db.put('Members', key, {chat, user, name, role:admin ? 'admin' : 'member'});
    return say('Registered as ' + name + '.\n' +
      (admin ? 'Create a task with /task making dashboard.\n' : '') +
      'Use /mine to see your tasks or /help for the command list.');
  }
  if (!member) {
    if (command || event.callbackId) say('Use /join first.');
    return;
  }
  const state = db.get('ConversationStates', key);
  if (command === 'stop') {
    db.put('ConversationStates', key, {expires:0});
    return say('Conversation closed.');
  }
  if (command === 'mine') {
    const tasks = groupTasks_(db, chat).filter(task => task.owner === user && task.status === 'open');
    return listMessages_(db, 'reply:' + id, chat, ['Your open tasks', ...tasks.map(task =>
      taskLine_(task, localDate_(at))), ...(tasks.length ? [] : ['None.'])], false, event.thread || null);
  }
  if (command === 'update') {
    const task = taskById_(db, chat, args);
    if (!task || task.owner !== user || task.status !== 'open') return say('Choose an open task assigned to you.');
    return promptProgress_(db, event, key, task, at);
  }
  if (event.callbackId) {
    if (event.text.startsWith('c:')) return checkResponse_(db, event, key, at);
    if (event.text.startsWith('p:') && admin && state?.type === 'create' &&
        state.step === 'priority' && state.expires > at && state.prompt === event.message) {
      const priority = event.text.slice(2);
      if (['low','medium','high'].includes(priority)) {
        return createPrompt_(db, event, key, {...state, priority, step:'deadline'}, at);
      }
    }
    return 'This button has expired. Start the command again.';
  }
  if (!command) {
    if (!state || state.expires <= at || !state.prompt || state.prompt !== event.replyTo) return;
    if (state.type === 'create' && admin) return createStep_(db, event, key, state, at);
    if (state.type === 'progress') return saveProgress_(db, event, key, state, at);
    return;
  }
  if (!['task','members','assign','edit','cancel','reopen','schedule','dashboard','quota'].includes(command)) {
    return say('Commands are listed in /help.');
  }
  if (!admin) return say('Only a project administrator can use this command.');
  if (command === 'members') {
    return listMessages_(db, 'reply:' + id, chat, ['Registered members', ...groupMembers(db, chat)
      .map(person => person.name + ' · ' + person.user + (person.role === 'admin' ? ' · admin' : ''))],
      false, event.thread || null);
  }
  if (command === 'task') {
    if (args) {
      if (args.length > 600) return say('Keep the task description to 600 characters or fewer.');
      return saveNewTask_(db, event, {description:args, owner:user,
        category:'General', priority:'medium', deadline:''}, at);
    }
    const description = event.source.trim().slice(0, 600);
    return createPrompt_(db, event, key, {type:'create', step:description ? 'owner' : 'description',
      description}, at);
  }
  if (command === 'dashboard') {
    refreshDashboard_(db, chat, at, args === 'reset' ? id : undefined);
    return say('Dashboard refresh queued. Use /dashboard reset if the original was deleted.');
  }
  if (command === 'schedule') return configureSchedule_(db, event);
  if (command === 'quota') return say(quotaReport_(db, at));
  const [taskId, ...parts] = args.split(/\s+/);
  const task = taskById_(db, chat, taskId);
  if (!task) return say('Task ID was not found in this group.');
  if (task.lastEvent === id) return say('Saved ' + task.id + '.');
  let change;
  if (command === 'assign') {
    const owner = parts[0];
    if (parts.length !== 1 || !db.get('Members', chat + ':' + owner)) {
      return say('Use /assign ID USER_ID. Find IDs with /members.');
    }
    change = {owner};
  }
  if (command === 'edit') {
    const fields = parseTaskFields_(args.slice(taskId.length).trim());
    if (!fields) return say('Use /edit ID description | category | low/medium/high | YYYY-MM-DD.');
    change = fields;
  }
  if (command === 'cancel') {
    if (task.status !== 'open') return say('Only open tasks can be cancelled.');
    change = {status:'cancelled', closedAt:at};
  }
  if (command === 'reopen') {
    if (task.status === 'open') return say('That task is already open.');
    change = {status:'open', closedAt:null};
  }
  audit_(db, event, command, task.id, at);
  db.put('Tasks', task.id, {...task, ...change,
    version:task.version + Number(command !== 'edit'), lastEvent:id});
  say('Saved ' + task.id + '.');
}

function groupMembers_(db, chat) {
  return db.all('Members').map(([, member]) => member).filter(member => member.chat === chat);
}

function groupTasks_(db, chat) {
  return db.all('Tasks').map(([, task]) => task).filter(task => task.chat === chat);
}

function taskById_(db, chat, id) {
  const task = db.get('Tasks', id.toUpperCase());
  return task?.chat === chat ? task : null;
}

function audit_(db, event, action, target, at) {
  db.put('AuditLogs', event.id, {chat:event.chat, actor:event.user, action, target, at});
}

function saveNewTask_(db, event, fields, at) {
  let id;
  do {
    id = 'T' + Utilities.getUuid().replace(/-/g, '').slice(0, 10).toUpperCase();
  } while (db.get('Tasks', id));
  const creatorName = event.name || db.get('Members', event.chat + ':' + event.user)?.name || event.user;
  const assignee = db.get('Members', event.chat + ':' + fields.owner)?.name || fields.owner;
  audit_(db, event, 'create', id, at);
  db.put('Tasks', id, {...fields, id, chat:event.chat, createdBy:event.user, creatorName,
    version:1, status:'open', createdAt:at, lastEvent:event.id});
  const detail = [
    '<b>Task added</b>',
    escapeHtml_(fields.description),
    '',
    '<b>Added by</b> ' + escapeHtml_(creatorName),
    '<b>Assigned to</b> ' + escapeHtml_(fields.owner === event.user ? creatorName : assignee),
    '<b>Weekly check-in</b> ' + weeklyCheckTime_(db, event.chat),
    ...(fields.deadline ? ['<b>Deadline</b> ' + fields.deadline] : []),
    '<b>Task ID</b> <code>' + id + '</code>',
  ];
  reply_(db, event, detail.join('\n'), {params:{parse_mode:'HTML'}});
}

function parseTaskFields_(text) {
  const [description, category, priority, deadline, ...extra] = text.split('|').map(value => value.trim());
  if (!description || description.length > 600 || !category || category.length > 60 || extra.length ||
      !['low','medium','high'].includes(priority) || !validDate_(deadline)) return null;
  return {description, category, priority, deadline};
}

function prompt_(db, event, key, state, text, at, markup = {force_reply:true}) {
  const promptKey = 'reply:' + event.id;
  db.put('ConversationStates', key, {...state, event:event.id, promptKey, prompt:'',
    expires:at + DAY});
  reply_(db, event, text, {effect:{type:'prompt', key}, params:{reply_markup:markup,
    reply_parameters:{message_id:event.message, allow_sending_without_reply:true}}});
}

function createPrompt_(db, event, key, state, at, error = '') {
  const prompts = {
    description:'Reply with a task description (up to 600 characters).',
    owner:'Reply with the member’s numeric ID. Use /members to find it.',
    category:'Reply with a category (up to 60 characters).',
    priority:'Choose the priority.',
    deadline:'Reply with the deadline in YYYY-MM-DD format.'
  };
  const markup = state.step === 'priority' ?
    buttons_([[['Low','p:low'],['Medium','p:medium'],['High','p:high']]]) : undefined;
  prompt_(db, event, key, state, error + prompts[state.step], at, markup);
}

function createStep_(db, event, key, state, at) {
  const value = event.text.trim();
  const next = {...state};
  switch (state.step) {
    case 'description':
      if (!value || value.length > 600) break;
      Object.assign(next, {description:value, step:'owner'});
      return createPrompt_(db, event, key, next, at);
    case 'owner':
      if (!db.get('Members', event.chat + ':' + value)) break;
      Object.assign(next, {owner:value, step:'category'});
      return createPrompt_(db, event, key, next, at);
    case 'category':
      if (!value || value.length > 60) break;
      Object.assign(next, {category:value, step:'priority'});
      return createPrompt_(db, event, key, next, at);
    case 'deadline': {
      if (!validDate_(value)) break;
      saveNewTask_(db, event, {description:state.description, owner:state.owner,
        category:state.category, priority:state.priority, deadline:value}, at);
      return db.put('ConversationStates', key, {expires:0});
    }
    default:
      return;
  }
  createPrompt_(db, event, key, state, at, 'That value is invalid. ');
}

function promptProgress_(db, event, key, task, at, check = '', error = '') {
  prompt_(db, event, key, {type:'progress', task:task.id, version:task.version, check},
    error + 'Reply with a progress remark for ' + task.id +
    '. Optional format: remark | blocker | YYYY-MM-DD. Leave unused fields blank.', at);
}

function saveProgress_(db, event, key, state, at) {
  const task = taskById_(db, event.chat, state.task);
  if (!task || task.owner !== event.user || task.status !== 'open' || task.version !== state.version) {
    return reply_(db, event, 'This task has changed. Use /mine to find your current tasks.');
  }
  const progress = progressInput_(event.text);
  if (!progress) return promptProgress_(db, event, key, task, at, state.check, 'Invalid progress entry. ');
  const week = weekOf_(localDate_(at));
  const active = db.get('Checkins', checkKey_(task, week));
  if (state.check && (state.check !== checkKey_(task, week) || !active ||
      !['remark','answered'].includes(active.status))) {
    return reply_(db, event, 'That check-in expired. Use /update ' + task.id + '.');
  }
  db.put('ProgressHistory', event.id, {chat:event.chat, task:task.id, user:event.user, at, ...progress});
  if (active && ['waiting','remark'].includes(active.status)) {
    const answered = {...active, status:'answered', response:event.id};
    db.put('Checkins', checkKey_(task, week), answered);
    editCheckinCards_(db, event, task, answered, at);
  }
  reply_(db, event, 'Progress saved for ' + task.id + '.');
  db.put('ConversationStates', key, {expires:0});
}

function checkKey_(task, week) {
  return task.id + ':' + task.version + ':' + week;
}

function checkResponse_(db, event, key, at) {
  const [, taskId, version, choice] = event.text.split(':');
  const task = taskById_(db, event.chat, taskId || '');
  const week = weekOf_(localDate_(at));
  const id = task && checkKey_(task, week);
  const check = id && db.get('Checkins', id);
  if (!check || task.owner !== event.user || check.owner !== event.user ||
      String(task.version) !== version || ![check.prompt, check.followPrompt].includes(event.message)) {
    return 'This check-in belongs to another member or has expired.';
  }
  if (task.lastEvent === event.id && choice === 'y') {
    db.put('Checkins', id, {...check, status:'completed', response:event.id});
    return 'Task marked done.';
  }
  if (task.status !== 'open' || !['waiting','remark','answered'].includes(check.status)) {
    return 'This check-in is closed.';
  }
  if (choice === 'n') {
    if (check.status === 'answered') return 'Your progress is already recorded.';
    const waiting = {...check, status:'remark'};
    db.put('Checkins', id, waiting);
    promptProgress_(db, event, key, task, at, id);
    editCheckinCards_(db, event, task, waiting, at);
    return 'Reply to the bot’s progress prompt.';
  }
  if (choice !== 'y') return;
  db.put('ProgressHistory', event.id, {chat:event.chat, task:task.id,
    user:event.user, at, remark:'Task completed.', blocker:'', eta:''});
  audit_(db, event, 'complete', task.id, at);
  db.put('Tasks', task.id, {...task, status:'completed', closedAt:at, lastEvent:event.id});
  const completed = {...check, status:'completed', response:event.id};
  db.put('Checkins', id, completed);
  editCheckinCards_(db, event, task, completed, at);
  return 'Task marked done.';
}
