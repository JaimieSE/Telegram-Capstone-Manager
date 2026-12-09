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
