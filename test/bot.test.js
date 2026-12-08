const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync, readdirSync} = require('node:fs');
const vm = require('node:vm');
const {randomUUID} = require('node:crypto');
const {join} = require('node:path');

function bot() {
  const source = join(__dirname, '..', 'src');
  const state = new Map();
  const requests = [];
  const responses = [];
  const context = vm.createContext({
    console, SpreadsheetApp:{flush() {}},
    Utilities:{getUuid:randomUUID, formatDate(date, zone, pattern) {
      const iso = new Date(+date + 8 * 3600000).toISOString();
      return pattern === 'HH:mm' ? iso.slice(11,16) : iso.slice(0,10);
    }},
    UrlFetchApp:{fetch(url, options) {
      requests.push({method:url.split('/').at(-1), ...JSON.parse(options.payload)});
      const next = responses.shift() || {ok:true, result:{message_id:requests.length}};
      if (next instanceof Error) throw next;
      return {getResponseCode:() => next.error_code || 200, getContentText:() => JSON.stringify(next)};
    }}
  });
  for (const file of readdirSync(source).filter(file => file.endsWith('.js'))) {
    vm.runInContext(readFileSync(join(source,file), 'utf8'), context, {filename:file});
  }
  const db = {
    get(table,key) { return state.get(table)?.get(key); },
    all(table) { return [...(state.get(table) || [])]; },
    put(table,key,value) {
      if (!state.has(table)) state.set(table,new Map());
      state.get(table).set(key, JSON.parse(JSON.stringify(value)));
    }
  };
  db.put('Settings','group:-1',{active:true});
  db.put('Members','-1:10',{chat:'-1', user:'10', name:'Owner', role:'admin'});
  db.put('Members','-1:20',{chat:'-1', user:'20', name:'Student', role:'member'});
  const task = {id:'T100', chat:'-1', owner:'20', description:'Model the chassis', category:'CAD',
    priority:'high', deadline:'2026-12-18', status:'open', version:1};
  db.put('Tasks',task.id,task);
  return {context, db, task, requests, responses};
}

const friday = Date.parse('2026-12-11T10:05:00Z');
const event = (id, properties) => ({id:'u' + id, chat:'-1', user:'20',
  text:'', args:'', message:'90', ...properties});

test('date validation, Singapore weeks and calendar arithmetic', () => {
  const {context:c} = bot();
  assert.equal(c.validDate_('2026-02-29'), false);
  assert.equal(c.validDate_('2028-02-29'), true);
  assert.equal(c.validDate_(undefined), false);
  assert.equal(c.weekOf_(c.localDate_(Date.parse('2026-12-13T16:00Z'))), '2026-12-14');
  assert.equal(c.deadlineDays_('2027-01-01','2026-12-31'), 1);
  assert.equal(c.dueSlot_(friday,'fri@18:00'), true);
});

test('webhook normalization rejects unsolicited and foreign group messages', () => {
  const {context:c} = bot();
  const config = {GROUP_ID:'-1',BOT_USERNAME:'capstone_bot'};
  const message = {chat:{id:-1,type:'supergroup'}, from:{id:20,first_name:'Student'},message_id:123};
  assert.equal(c.normalizeEvent_({update_id:5,message:{...message,text:'Hi all'}},config), null);
  assert.equal(c.normalizeEvent_({update_id:5,message:{...message,text:'/help@other_bot'}},config),null);
  const accepted = c.normalizeEvent_({update_id:5,message:{...message,text:'/task@capstone_bot',
    reply_to_message:{text:'Create a CAD model.'}}},config);
  assert.equal(accepted.source,'Create a CAD model.');
  assert.equal(accepted.user,'20');
  assert.equal(c.normalizeEvent_({update_id:5,message:{...message,text:'/help',
    chat:{id:-2,type:'group'}}},config),null);
});

test('weekly check-in, permission and prompt binding, required remark and deduplication', () => {
  const {context:c,db,task} = bot();
  const key = 'T100:1:2026-12-07';
  c.scheduleCheck_(db,task,'2026-12-07',false,friday);
  c.scheduleCheck_(db,task,'2026-12-07',false,friday);
  assert.equal(db.all('ScheduledJobs').length, 1);
  const job = db.get('ScheduledJobs','check:' + key);
  assert.equal(job.payload.reply_markup.inline_keyboard[0][0].text,'✅ Done');
  assert.equal(job.payload.reply_markup.inline_keyboard[0][1].text,'❌ Not done');
  c.applyDelivery_(db,job,'check:' + key,{message_id:90});
  c.handleEvent_(db,event(1,{user:'10',callbackId:'a',text:'c:T100:1:y'}),friday);
  assert.equal(db.get('Tasks','T100').status,'open');
  c.handleEvent_(db,event(2,{callbackId:'b',text:'c:T100:1:n'}),friday);
  assert.equal(db.get('Checkins',key).status,'remark');
  assert.match(db.get('ScheduledJobs','check-response:u2:90').payload.text,/progress remark needed/);
  c.applyDelivery_(db,db.get('ScheduledJobs','reply:u2'),'reply:u2',{message_id:91});
  c.handleEvent_(db,event(3,{replyTo:'99',text:'incorrect reply'}),friday);
  assert.equal(db.all('ProgressHistory').length,0);
  const progress = event(4,{replyTo:'91',text:'Waiting on drawings | supplier | 2026-12-16'});
  db.put('ProcessedUpdates','u4',{at:friday});
  c.acceptEvent_(db,{},progress);
  c.acceptEvent_(db,{},progress);
  assert.equal(db.all('ProgressHistory').length,1);
  assert.equal(db.get('ProgressHistory','u4').eta,'2026-12-16');
  assert.equal(db.get('Checkins',key).status,'answered');
  assert.match(db.get('ScheduledJobs','check-response:u4:90').payload.text,/progress recorded/);
  assert.doesNotMatch(db.get('ScheduledJobs','check-response:u4:90').payload.text,/Waiting on drawings/);
  c.scheduleCheck_(db,task,'2026-12-07',true,friday);
  assert.equal(db.get('ScheduledJobs','follow:' + key),undefined);
});

test('reassignment invalidates old callbacks and completion stops reminders', () => {
  const {context:c,db,task} = bot();
  c.scheduleCheck_(db,task,'2026-12-07',false,friday);
  const original = db.get('ScheduledJobs','check:T100:1:2026-12-07');
  c.applyDelivery_(db,original,'check:T100:1:2026-12-07',{message_id:90});
  c.handleEvent_(db,event(1,{user:'10',command:'assign',args:'T100 10'}),friday);
  c.handleEvent_(db,event(2,{callbackId:'b',text:'c:T100:1:y'}),friday);
  const reassigned = db.get('Tasks','T100');
  assert.equal(reassigned.status,'open');
  c.scheduleCheck_(db,reassigned,'2026-12-14',false,friday + 7 * 86400000);
  const key = 'check:T100:2:2026-12-14';
  c.applyDelivery_(db,db.get('ScheduledJobs',key),key,{message_id:190});
  c.handleEvent_(db,event(3,{user:'10',message:'190',callbackId:'c',text:'c:T100:2:y'}),
    friday + 7 * 86400000);
  assert.equal(db.get('Tasks','T100').status,'completed');
  assert.equal(db.get('Checkins','T100:2:2026-12-14').status,'completed');
  const complete = db.get('ScheduledJobs','check-response:u3:190').payload;
  assert.match(complete.text,/<b>Status<\/b> Done/);
  assert.equal(complete.reply_markup.inline_keyboard.length,0);
  assert.equal(db.get('ScheduledJobs','reply:u3'),undefined);
});

test('event journal resumes a partially applied mutation without re-planning', () => {
  const {context:c,db} = bot();
  const put = db.put;
  const change = event(7,{user:'10',command:'assign',args:'T100 10'});
  db.put = (table,key,value) => {
    if (table === 'Tasks') throw Error('sheet unavailable');
    put(table,key,value);
  };
  assert.throws(() => c.acceptEvent_(db,{},change), /sheet unavailable/);
  assert.equal(db.get('ProcessedUpdates','u7').state,'pending');
  db.put = put;
  c.recoverEvents_(db,{});
  c.acceptEvent_(db,{},change);
  assert.equal(db.get('Tasks','T100').version,2);
  assert.equal(db.get('ProcessedUpdates','u7').state,'done');
});

test('guided task conversion takes priority via a scoped keyboard', () => {
  const {context:c, db} = bot();
  const admin = (id, details) => event(id,{user:'10', ...details});
  const applyPrompt = (id, message) => {
    const key = 'reply:u' + id;
    c.applyDelivery_(db,db.get('ScheduledJobs',key),key,{message_id:message});
  };
  c.handleEvent_(db,admin(11,{command:'task',source:'Build the jig'}),friday);
  applyPrompt(11,111);
  c.handleEvent_(db,admin(12,{replyTo:'111',text:'20'}),friday);
  applyPrompt(12,112);
  c.handleEvent_(db,admin(13,{replyTo:'112',text:'Manufacturing'}),friday);
  applyPrompt(13,113);
  c.handleEvent_(db,admin(14,{message:'113',callbackId:'priority',text:'p:high'}),friday);
  applyPrompt(14,114);
  c.handleEvent_(db,admin(15,{replyTo:'114',text:'2026-12-24'}),friday);
  const created = db.all('Tasks').map(([, task]) => task).find(task => task.id !== 'T100');
  assert.match(created.id,/^T[0-9A-F]{10}$/);
  assert.equal(created.description,'Build the jig');
  assert.equal(created.owner,'20');
  assert.equal(created.createdBy,'10');
  assert.equal(created.priority,'high');
});

test('one-line task creation records the sender and schedules a Friday check-in', () => {
  const {context:c, db} = bot();
  const quick = event(31,{user:'10', name:'Owner & Lead', command:'task', args:'making <dashboard>'});
  c.acceptEvent_(db,{},quick);
  c.acceptEvent_(db,{},quick);
  const tasks = db.all('Tasks').map(([, task]) => task).filter(task => task.id !== 'T100');
  assert.equal(tasks.length,1);
  const [created] = tasks;
  assert.equal(created.description,'making <dashboard>');
  assert.equal(created.owner,'10');
  assert.equal(created.createdBy,'10');
  assert.equal(created.creatorName,'Owner & Lead');
  assert.equal(created.deadline,'');
  assert.equal(c.overdue_(created,'2026-12-11'),false);
  const confirmation = db.get('ScheduledJobs','reply:u31').payload;
  assert.match(confirmation.text,/making &lt;dashboard&gt;/);
  assert.match(confirmation.text,/Owner &amp; Lead/);
  assert.match(confirmation.text,/Friday at 6:00 PM Singapore time/);
  assert.equal(confirmation.parse_mode,'HTML');
  c.tickGroup_(db,'-1',friday);
  const key = 'check:' + created.id + ':1:2026-12-07';
  assert.equal(db.get('ScheduledJobs',key).method,'sendMessage');
  assert.equal(db.get('Checkins',key.slice(6)).owner,'10');
});

test('help lists commands by role and members cannot create administrator tasks', () => {
  const {context:c, db} = bot();
  c.handleEvent_(db,event(41,{user:'10',command:'help'}),friday);
  c.handleEvent_(db,event(42,{command:'help'}),friday);
  c.handleEvent_(db,event(43,{command:'task',args:'unauthorized task'}),friday);
  const adminHelp = db.get('ScheduledJobs','reply:u41').payload.text;
  const memberHelp = db.get('ScheduledJobs','reply:u42').payload.text;
  assert.match(adminHelp,/<b>Manage tasks<\/b>\n\/task description —/);
  assert.match(adminHelp,/<b>Project settings<\/b>/);
  assert.match(memberHelp,/<b>Your tasks<\/b>\n\/join —/);
  assert.doesNotMatch(memberHelp,/\/assign TASK_ID/);
  assert.equal(db.all('Tasks').length,1);
});

test('429 is retried after retry_after, uncertain sends are not repeated', () => {
  const {context:c,db,responses,requests} = bot();
  const now = Date.now();
  c.enqueue_(db,'reminder','-1','Reminder',{background:true});
  responses.push({ok:false,error_code:429,parameters:{retry_after:20}},new Error('timeout'));
  const config = {GROUP_ID:'-1'};
  c.deliver_(db,config,1,now);
  assert.equal(db.get('ScheduledJobs','reminder').state,'pending');
  c.deliver_(db,config,1,now + 19000);
  assert.equal(requests.length,1);
  c.deliver_(db,config,1,now + 20000);
  assert.equal(db.get('ScheduledJobs','reminder').state,'uncertain');
  c.deliver_(db,config,1,now + 600000);
  assert.equal(requests.length,2);
  assert.ok(requests.every(request => request.allow_paid_broadcast === undefined));
});

test('quota pressure defers background sends before interactive replies', () => {
  const {context:c,db,requests} = bot();
  const now = Date.now();
  db.put('Settings','meter:' + c.localDate_(now),{fetch:3000,runtime:0});
  c.enqueue_(db,'previous-group','-2','Unsent response for the previous group');
  c.enqueue_(db,'background','-1','Weekly report',{background:true});
  c.enqueue_(db,'interactive','-1','Your tasks');
  c.deliver_(db,{GROUP_ID:'-1'},2,now);
  assert.equal(requests.length,1);
  assert.equal(requests[0].text,'Your tasks');
  assert.equal(db.get('ScheduledJobs','background').state,'pending');
});

test('forum commands reply in their own topic and scheduled sends use the admin setup topic', () => {
  const {context:c,db} = bot();
  const topicCommand = c.normalizeEvent_({update_id:25, message:{
    chat:{id:-1,type:'supergroup'}, from:{id:10,first_name:'Owner'}, message_id:210,
    is_topic_message:true, message_thread_id:206, text:'/identify@capstone_bot'
  }}, {GROUP_ID:'-1', BOT_USERNAME:'capstone_bot'});
  c.handleEvent_(db,topicCommand,friday);
  assert.equal(db.get('Settings','group:-1').thread,206);
  c.enqueue_(db,'weekly-topic','-1','Weekly report',{background:true});
  assert.equal(db.get('ScheduledJobs','weekly-topic').payload.message_thread_id,206);
  c.handleEvent_(db,event(26,{command:'mine',thread:209}),friday);
  assert.equal(db.get('ScheduledJobs','reply:u26:0').payload.message_thread_id,209);
  c.handleEvent_(db,event(27,{command:'mine'}),friday);
  assert.equal(db.get('ScheduledJobs','reply:u27:0').payload.message_thread_id,undefined);
});

test('only addressed commands and bound replies in the selected topic are auto-deleted', () => {
  const {context:c,db,requests} = bot();
  const config = {GROUP_ID:'-1', ADMIN_ID:'10'};
  db.put('Settings','group:-1',{active:true,thread:206});
  c.acceptEvent_(db,config,event(55,{command:'help',thread:209}));
  c.acceptEvent_(db,config,event(56,{command:'other_bot_command',thread:206}));
  c.acceptEvent_(db,config,event(57,{replyTo:'91',text:'Unrelated reply',thread:206}));
  const help = event(58,{command:'help',message:'210',replyTo:'123',thread:206});
  c.acceptEvent_(db,config,help);
  c.acceptEvent_(db,config,help);
  assert.equal(db.all('ScheduledJobs').length,2);
  c.deliver_(db,config,3);
  assert.equal(requests[0].method,'deleteMessage');
  assert.equal(requests[0].message_id,210);
  assert.equal(requests[1].method,'sendMessage');
  assert.equal(requests[1].disable_notification,true);
  assert.equal(requests[1].message_thread_id,206);
});
