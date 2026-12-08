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
  const {background = false, effect, method = 'sendMessage', params = {},
    thread = db.get('Settings', 'group:' + chat)?.thread} = options;
  db.put('ScheduledJobs', key, {kind:'outbox', state:'pending', chat, method, background,
    effect, payload:{chat_id:chat, ...(text ? {text} : {}),
      ...(method === 'sendMessage' && thread ? {message_thread_id:thread} : {}), ...params}, at:Date.now()});
}

function reply_(db, event, text, options) {
  enqueue_(db, 'reply:' + event.id, event.chat, text, {...options, thread:event.thread || null,
    params:{disable_notification:true,...options?.params}});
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
    if (job.effect?.type === 'checkin') {
      const check = db.get('Checkins', job.effect.key);
      const task = check && db.get('Tasks', check.task);
      if (!task || task.status !== 'open' || task.version !== check.version ||
          !['waiting','remark'].includes(check.status) || check.week !== weekOf_(date) ||
          (!job.effect.follow && check.status !== 'waiting')) {
        db.put('ScheduledJobs', key, {...job, state:'skipped'});
        continue;
      }
    }
    if (job.effect?.type === 'checkinEdit') {
      const check = db.get('Checkins', job.effect.key);
      const task = check && db.get('Tasks', check.task);
      if (check?.status !== job.effect.status || task?.version !== check?.version) {
        db.put('ScheduledJobs', key, {...job, state:'skipped'});
        continue;
      }
    }
    if (job.effect?.type === 'deadline') {
      const task = db.get('Tasks', job.effect.task);
      if (!task || task.status !== 'open' || task.version !== job.effect.version ||
          task.deadline !== job.effect.deadline || task.deadline <= date) {
        db.put('ScheduledJobs', key, {...job, state:'skipped'});
        continue;
      }
    }
    if (job.effect?.type === 'dashboard' || job.effect?.type === 'dashboardEdit') {
      if (db.get('Settings', 'dashboard:' + job.chat)?.pending !== key) {
        db.put('ScheduledJobs', key, {...job, state:'skipped'});
        continue;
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
  if (!effect) return;
  if (effect.type === 'prompt') {
    const state = db.get('ConversationStates', effect.key);
    if (state?.promptKey === key) {
      db.put('ConversationStates', effect.key, {...state, prompt: String(result.message_id)});
    }
  }
  if (effect.type === 'checkin') {
    const check = db.get('Checkins', effect.key);
    db.put('Checkins', effect.key, {...check,
      [effect.follow ? 'followPrompt' : 'prompt']:String(result.message_id)});
  }
  if (effect.type === 'dashboardEdit') {
    const record = db.get('Settings', effect.key);
    db.put('Settings', effect.key, {...record, text:job.payload.text});
  }
  if (effect.type === 'dashboard') {
    const record = db.get('Settings', 'dashboard:' + job.chat);
    if (record?.pending !== key) return;
    const message = String(result.message_id);
    enqueue_(db, 'pin:' + key, job.chat, '', {method:'pinChatMessage',
      params:{message_id:message, disable_notification:true}});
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
