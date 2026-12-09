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
  const properties = {};
  const context = vm.createContext({
    console, SpreadsheetApp:{flush() {}}, properties,
    PropertiesService:{getScriptProperties:() => ({setProperty(k, v) { properties[k] = v; },
      getProperties:() => ({...properties}), deleteProperty(k) { delete properties[k]; }})},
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
  db.put('Members','-1:10',{chat:'-1', user:'10', name:'Owner', username:'owner', role:'admin'});
  db.put('Members','-1:20',{chat:'-1', user:'20', name:'John', username:'john', role:'member'});
  const task = {id:'T100', chat:'-1', owner:'20', description:'Model the chassis',
    due:'2026-12-11', status:'open', version:1, card:'500', cardJob:'card:T100:1', cardRevision:1};
  db.put('Tasks',task.id,task);
  return {context, db, task, requests, responses, properties};
}


// Friday 11 Dec 2026 18:05 Singapore time.
const friday = Date.parse('2026-12-11T10:05:00Z');
const monday = Date.parse('2026-12-07T02:00:00Z');
const event = (id, properties) => ({id:'u' + id, chat:'-1', user:'20', name:'John', username:'john',
  text:'', args:'', message:'90', ...properties});
const jobs = (db, prefix) => db.all('ScheduledJobs').filter(([key]) => key.startsWith(prefix));
const deliver = (c, db, key, id) => c.applyDelivery_(db, db.get('ScheduledJobs', key), key, {message_id:id});

test('dates: Singapore weeks, d/m parsing and default Friday due date', () => {
  const {context:c} = bot();
  assert.equal(c.validDate_('2026-02-29'), false);
  assert.equal(c.weekOf_(c.localDate_(Date.parse('2026-12-13T16:00Z'))), '2026-12-14');
  assert.equal(c.dueSlot_(friday,'fri@18:00'), true);
  assert.equal(c.parseDate_('18/12','2026-12-08'), '2026-12-18');
  assert.equal(c.parseDate_('5/1','2026-12-08'), '2027-01-05');
  assert.equal(c.parseDate_('31/02','2026-12-08'), null);
  assert.equal(c.parseDate_('2026-12-20','2026-12-08'), '2026-12-20');
  assert.equal(c.defaultDue_(monday,'fri@18:00'), '2026-12-11');
  assert.equal(c.defaultDue_(friday,'fri@18:00'), '2026-12-18');
  assert.equal(c.showDate_('2026-12-10'), 'Thu 10/12');
});

test('a member adds their own task in one line; the card shows task, @assignee, due and status', () => {
  const {context:c, db} = bot();
  c.acceptEvent_(db, {}, event(1, {command:'task', args:'Creating a <dashboard>'}));
  const task = db.get('Tasks','T1');
  assert.equal(task.owner,'20');
  assert.equal(task.createdBy,'20');
  assert.equal(task.due,'2026-12-11');
  const card = db.get('ScheduledJobs','card:T1:1').payload;
  assert.match(card.text,/<b>Task:<\/b>\nCreating a &lt;dashboard&gt;\n<b>Assigned:<\/b>\n@john\n<b>Due:<\/b>\nFri 11\/12\n<b>Status:<\/b>\n⏳ In progress/);
  assert.deepEqual(card.reply_markup.inline_keyboard[0].map(b => b.text), ['✅ Done','❌ Not done']);
  assert.equal(card.disable_notification, true);
  // The command is deleted only because it was recorded.
  assert.equal(db.get('ScheduledJobs','delete:u1').method,'deleteMessage');
  // No separate confirmation message.
  assert.equal(db.get('ScheduledJobs','reply:u1'), undefined);
});

test('invalid input is not deleted', () => {
  const {context:c, db} = bot();
  c.acceptEvent_(db, {}, event(2, {command:'task', args:'thing | 99/99'}));
  assert.equal(db.all('Tasks').length, 1);
  assert.equal(db.get('ScheduledJobs','delete:u2'), undefined);
  assert.match(db.get('ScheduledJobs','reply:u2').payload.text,/couldn’t read that date/);
  c.acceptEvent_(db, {}, event(3, {command:'task', args:'@owner write report'}));
  assert.equal(db.get('ScheduledJobs','delete:u3'), undefined, 'members cannot assign others');
});

test('admin assigns by @username or by replying to a teammate; custom due dates', () => {
  const {context:c, db} = bot();
  c.handleEvent_(db, event(4, {user:'10', name:'Owner', username:'owner', command:'task', args:'@john Write report | 18/12'}), monday);
  assert.equal(db.get('Tasks','T1').owner,'20');
  assert.equal(db.get('Tasks','T1').due,'2026-12-18');
  assert.equal(db.get('ScheduledJobs','card:T1:1').payload.disable_notification, false, 'assignee is pinged');
  c.handleEvent_(db, event(5, {user:'10', name:'Owner', username:'owner', command:'task', args:'',
    source:'I can do the slides', sourceUser:'30', sourceName:'Mary', sourceUsername:'mary'}), monday);
  assert.equal(db.get('Tasks','T2').owner,'30');
  assert.equal(db.get('Tasks','T2').description,'I can do the slides');
  assert.equal(db.get('Members','-1:30').username,'mary');
});

test('Done: only the assignee, card edited to Complete with what is left, then cleaned up later', () => {
  const {context:c, db, task} = bot();
  db.put('Tasks','T101',{...task, id:'T101', description:'Second task', card:'501', due:'2026-12-18', createdAt:1});
  const press = (id, user) => c.handleEvent_(db, event(id, {user, callbackId:'cb', message:'500', text:'c:T100:1:y'}), friday);
  assert.match(press(6,'10'), /Only John/);
  assert.equal(db.get('Tasks','T100').status,'open');
  assert.equal(press(7,'20'), 'Marked complete ✅');
  assert.equal(db.get('Tasks','T100').status,'completed');
  const [[editKey, edit]] = jobs(db,'edit:T100');
  const now = friday + 1000;
  // The edit text is rendered at send time.
  const {requests} = (() => { const b = {requests:[]}; return b; })();
  const card = c.cardMessage_(db, db.get('Tasks','T100'), now);
  assert.match(card.text,/<b>Status:<\/b>\n✅ Complete/);
  assert.match(card.text,/John: 1 task left · next: Second task/);
  assert.equal(card.markup.inline_keyboard.length, 0);
  const cleanup = db.get('ScheduledJobs','delete:-1:500');
  assert.ok(cleanup.next >= Date.now() + 86400000 - 5000, 'completed card removed after a day');
  assert.equal(edit.method,'editMessageText');
  // Stale card buttons are refused.
  assert.match(c.handleEvent_(db, event(8, {callbackId:'cb', message:'499', text:'c:T101:1:y'}), friday), /out of date/);
});

test('Not done asks for a note; the reply is recorded, then the reply and prompt are removed', () => {
  const {context:c, db} = bot();
  const config = {GROUP_ID:'-1'};
  db.put('ProcessedUpdates','u9',{at:friday});
  c.acceptEvent_(db, config, event(9, {callbackId:'cb', message:'500', text:'c:T100:1:n'}));
  assert.equal(db.get('Tasks','T100').check,'remark');
  const prompt = db.get('ScheduledJobs','reply:u9');
  assert.equal(prompt.payload.reply_markup.force_reply, true);
  deliver(c, db, 'reply:u9', 600);
  assert.equal(db.get('ScheduledJobs','delete:-1:600'), undefined, 'prompt has no timer');
  // A reply to some other message is ignored and left alone.
  c.acceptEvent_(db, config, event(10, {replyTo:'599', text:'random'}));
  assert.equal(db.get('ScheduledJobs','delete:u10'), undefined);
  db.put('ProcessedUpdates','u11',{at:friday});
  c.acceptEvent_(db, config, event(11, {replyTo:'600', message:'601', text:'Waiting on data from prof'}));
  const task = db.get('Tasks','T100');
  assert.equal(task.check,'answered');
  assert.equal(task.remark,'Waiting on data from prof');
  assert.equal(task.due,'2026-12-18', 'carried to next Friday');
  assert.equal(db.get('ProgressHistory','u11').remark,'Waiting on data from prof');
  assert.ok(db.get('ScheduledJobs','delete:u11'), 'reply removed after recording');
  assert.ok(db.get('ScheduledJobs','delete:-1:600'), 'prompt removed');
  assert.match(c.cardMessage_(db, task, friday).text,/❌ Not done — “Waiting on data from prof”/);
  assert.match(c.cardMessage_(db, task, friday).text,/\(carried over\)/);
});

test('Friday check-in reposts one card per open task with a ping; Saturday only for unanswered', () => {
  const {context:c, db, task} = bot();
  db.put('Tasks','T101',{...task, id:'T101', owner:'10', card:'501', cardRevision:1, check:null});
  c.tickGroup_(db,'-1',friday);
  c.tickGroup_(db,'-1',friday + 60000);
  const cards = jobs(db,'card:');
  assert.equal(cards.length, 2);
  for (const [, job] of cards) {
    assert.equal(job.payload.disable_notification, false);
    assert.match(job.payload.text,/🔔 <b>Weekly check-in<\/b>/);
  }
  assert.ok(db.get('ScheduledJobs','delete:-1:500'), 'old card removed so cards do not pile up');
  deliver(c, db, 'card:T100:2', 700);
  deliver(c, db, 'card:T101:2', 701);
  c.handleEvent_(db, event(12, {callbackId:'cb', message:'700', text:'c:T100:1:y'}), friday);
  c.tickGroup_(db,'-1',friday + 86400000);
  assert.equal(db.get('ScheduledJobs','card:T100:3'), undefined);
  assert.ok(db.get('ScheduledJobs','card:T101:3'), 'unanswered task reminded');
});

test('official deadlines are separate, remind on schedule and replace their previous reminder', () => {
  const {context:c, db} = bot();
  c.handleEvent_(db, event(13, {user:'10', command:'deadline', args:'18/12 Final report submission'}), monday);
  c.handleEvent_(db, event(14, {command:'deadline', args:'20/12 Poster upload'}), monday);
  assert.equal(db.get('Deadlines','D1').date,'2026-12-18');
  assert.equal(db.get('Deadlines','D2').title,'Poster upload', 'members can add deadlines');
  // Members remove only their own; the admin can remove any.
  c.handleEvent_(db, event(15, {command:'deldeadline', args:'D1'}), monday);
  assert.equal(db.get('Deadlines','D1').status,'active');
  c.handleEvent_(db, event(16, {command:'deldeadline', args:'D2'}), monday);
  assert.equal(db.get('Deadlines','D2').status,'removed');
  const note = db.get('ScheduledJobs','note:D1:new').payload;
  assert.match(note.text,/🎓 <b>OFFICIAL DEADLINE ADDED<\/b>\nFinal report submission\n<b>Due:<\/b> Fri 18\/12\/2026/);
  deliver(c, db, 'note:D1:new', 800);
  // 7 days before, 09:00 Singapore.
  c.tickGroup_(db,'-1',Date.parse('2026-12-11T01:30:00Z'));
  const reminder = db.get('ScheduledJobs','note:D1:d7');
  assert.match(reminder.payload.text,/IN 7 DAYS/);
  assert.ok(db.get('ScheduledJobs','delete:-1:800'));
  const board = c.dashboardText_(db,'-1',monday);
  assert.match(board,/🎓 <b>School deadlines<\/b>\n• Fri 18\/12 — Final report submission/);
  assert.match(board,/👥 <b>Team tasks<\/b>/);
});

test('Monday plan message asks for tasks and pings members without one', () => {
  const {context:c, db} = bot();
  c.tickGroup_(db,'-1',monday);
  const [[, plan]] = jobs(db,'weekly:-1:plan:2026-12-07:post');
  assert.match(plan.payload.text,/New week/);
  assert.match(plan.payload.text,/\/task what you are doing/);
  assert.match(plan.payload.text,/No task yet: @owner/);
  assert.doesNotMatch(plan.payload.text,/@john/);
});

test('help and errors remove themselves; help lists admin commands only for admins', () => {
  const {context:c, db} = bot();
  c.handleEvent_(db, event(15, {user:'10', command:'help'}), friday);
  c.handleEvent_(db, event(16, {command:'help'}), friday);
  const adminHelp = db.get('ScheduledJobs','reply:u15');
  assert.match(adminHelp.payload.text,/<b>Admin<\/b>/);
  assert.doesNotMatch(db.get('ScheduledJobs','reply:u16').payload.text,/<b>Admin<\/b>/);
  deliver(c, db, 'reply:u15', 900);
  assert.ok(db.get('ScheduledJobs','delete:-1:900').next > Date.now());
});

test('/setup from the admin in a new group switches the bot there in one step', () => {
  const {context:c, db, properties, responses, requests} = bot();
  const config = {GROUP_ID:'-1', ADMIN_ID:'10', BOT_USERNAME:'capstone_bot', BOT_TOKEN:'123:abc'};
  const update = (id, from, text) => ({update_id:id, message:{chat:{id:-200,type:'supergroup'},
    from:{id:from, first_name:'Owner', username:'owner'}, message_id:5, text}});
  assert.equal(c.normalizeEvent_(update(40, 20, '/setup@capstone_bot'), config), null, 'only the admin');
  assert.equal(c.normalizeEvent_(update(41, 10, '/task hi'), config), null);
  const setup = c.normalizeEvent_(update(42, 10, '/setup@capstone_bot'), config);
  responses.push({ok:true, result:{status:'administrator', can_delete_messages:true, can_pin_messages:false}});
  c.claimGroup_(db, config, setup);
  c.acceptEvent_(db, config, setup);
  assert.equal(properties.GROUP_ID, '-200');
  assert.equal(db.get('Settings','group:-1').active, false);
  assert.equal(db.get('Members','-200:10').role, 'admin');
  assert.equal(requests[0].method, 'getChatMember');
  assert.deepEqual(requests.slice(1).map(r => r.scope.type), ['chat','chat_administrators']);
  assert.ok(requests[2].commands.some(item => item.command === 'assign'));
  assert.ok(!requests[1].commands.some(item => item.command === 'assign'));
  assert.ok(requests[1].commands.some(item => item.command === 'deadline'));
  const manualKey = db.get('Settings','manual:-200').messageJob;
  assert.match(db.get('ScheduledJobs', manualKey).payload.text,/📖 <b>How to use this bot<\/b>/);
  c.applyDelivery_(db, db.get('ScheduledJobs', manualKey), manualKey, {message_id:44});
  assert.equal(db.get('Settings','manual:-200').message, '44');
  assert.equal(db.get('ScheduledJobs','pin:' + manualKey).payload.message_id, 44);
  const report = db.get('ScheduledJobs','reply:u42').payload.text;
  assert.match(report,/✅ Delete Messages/);
  assert.match(report,/❌ Pin Messages/);
  assert.ok(db.get('ScheduledJobs','delete:u42'));
  assert.ok(db.get('ScheduledJobs','dashboard:-200:u42'));
});

test('basic group upgraded to supergroup is followed automatically', () => {
  const {context:c, db, properties} = bot();
  const config = {GROUP_ID:'-1', ADMIN_ID:'10'};
  const migrate = c.normalizeEvent_({update_id:50, message:{chat:{id:-1,type:'group'}, message_id:3,
    migrate_to_chat_id:-1009}}, config);
  c.migrateGroup_(db, config, migrate.chat, migrate.migrateTo);
  assert.equal(properties.GROUP_ID, '-1009');
  assert.equal(db.get('Tasks','T100').chat, '-1009');
  assert.equal(db.get('Members','-1009:20').username, 'john');
  assert.equal(db.get('Settings','group:-1009').active, true);
});

test('webhook normalization ignores chatter and other bots, records reply authors', () => {
  const {context:c} = bot();
  const config = {GROUP_ID:'-1',BOT_USERNAME:'capstone_bot'};
  const message = {chat:{id:-1,type:'supergroup'}, from:{id:20,first_name:'John',username:'john'},message_id:123};
  assert.equal(c.normalizeEvent_({update_id:5,message:{...message,text:'Hi all'}},config), null);
  assert.equal(c.normalizeEvent_({update_id:5,message:{...message,text:'/help@other_bot'}},config),null);
  const accepted = c.normalizeEvent_({update_id:5,message:{...message,text:'/task@capstone_bot',
    reply_to_message:{text:'Create a CAD model.', from:{id:30, first_name:'Mary', username:'mary'}}}},config);
  assert.equal(accepted.source,'Create a CAD model.');
  assert.equal(accepted.sourceUser,'30');
  assert.equal(accepted.username,'john');
});

test('event journal resumes a partially applied mutation without re-planning', () => {
  const {context:c,db} = bot();
  const put = db.put;
  const change = event(7,{user:'10',name:'Owner',username:'owner',command:'assign',args:'T100 @owner'});
  db.put = (table,key,value) => {
    if (table === 'Tasks') throw Error('sheet unavailable');
    put(table,key,value);
  };
  assert.throws(() => c.acceptEvent_(db,{},change));
  db.put = put;
  assert.equal(db.get('ProcessedUpdates','u7').state,'pending');
  c.recoverEvents_(db,{});
  assert.equal(db.get('Tasks','T100').owner,'10');
  assert.equal(db.get('Tasks','T100').version,2);
  assert.equal(db.get('ProcessedUpdates','u7').state,'done');
});

test('deletes go first, replies are silent and in the selected topic', () => {
  const {context:c,db,requests} = bot();
  const config = {GROUP_ID:'-1', ADMIN_ID:'10'};
  db.put('Settings','group:-1',{active:true,thread:206});
  c.acceptEvent_(db,config,event(55,{command:'help',thread:209}));
  c.acceptEvent_(db,config,event(56,{command:'other_bot_command',thread:206}));
  c.acceptEvent_(db,config,event(58,{command:'help',message:'210',thread:206}));
  c.deliver_(db,config,3);
  assert.equal(requests[0].method,'deleteMessage');
  assert.equal(requests[0].message_id,210);
  assert.equal(requests[1].method,'sendMessage');
  assert.equal(requests[1].disable_notification,true);
  assert.equal(requests[1].message_thread_id,206);
  assert.equal(requests.length, 2);
});

test('card edits always send the latest text; 429 is retried', () => {
  const {context:c,db,requests,responses} = bot();
  const now = Date.now();
  c.handleEvent_(db, event(60, {callbackId:'cb', message:'500', text:'c:T100:1:y'}), now);
  c.deliver_(db,{GROUP_ID:'-1'},5,now);
  const edit = requests.find(r => r.method === 'editMessageText' && r.message_id === 500);
  assert.match(edit.text,/✅ Complete/);
  c.enqueue_(db,'reminder','-1','Reminder',{background:true});
  responses.push({ok:false,error_code:429,parameters:{retry_after:20}});
  c.deliver_(db,{GROUP_ID:'-1'},1,now + 10000);
  assert.equal(db.get('ScheduledJobs','reminder').state,'pending');
});

test('bot only takes commands in topics an admin has switched on', () => {
  const {context:c, db} = bot();
  const config = {GROUP_ID:'-1', ADMIN_ID:'10'};
  const admin = {user:'10', name:'Owner', username:'owner'};
  // Home topic 206 via /setup; topic 300 is off.
  c.acceptEvent_(db, config, event(70, {...admin, command:'setup', thread:206}));
  assert.deepEqual(db.get('Settings','group:-1').threads, [206], 'General is off unless enabled');
  c.acceptEvent_(db, config, event(71, {...admin, command:'disable'}));
  assert.deepEqual(db.get('Settings','group:-1').threads, [206]);
  c.acceptEvent_(db, config, event(72, {command:'task', args:'off-topic task', thread:300}));
  assert.equal(db.get('Tasks','T1'), undefined);
  assert.equal(db.get('ScheduledJobs','delete:u72'), undefined, 'ignored messages are left alone');
  c.acceptEvent_(db, config, event(73, {command:'enable', thread:300}));
  assert.deepEqual(db.get('Settings','group:-1').threads, [206], 'members cannot switch topics');
  c.acceptEvent_(db, config, event(74, {...admin, command:'enable', thread:300}));
  c.acceptEvent_(db, config, event(75, {command:'task', args:'now allowed', thread:300}));
  assert.equal(db.get('Tasks','T1').description, 'now allowed');
  // Cards go to the home topic; the home topic cannot be disabled.
  assert.equal(db.get('ScheduledJobs','card:T1:1').payload.message_thread_id, 206);
  c.acceptEvent_(db, config, event(76, {...admin, command:'disable', thread:206}));
  assert.ok(db.get('Settings','group:-1').threads.includes(206));
  // Buttons on the bot's cards still work from the home topic.
  db.put('Tasks','T1',{...db.get('Tasks','T1'), card:'777'});
  c.acceptEvent_(db, config, event(77, {callbackId:'cb', message:'777', thread:206, text:'c:T1:1:y'}));
  assert.equal(db.get('Tasks','T1').status, 'completed');
});

test('official deadline reminders can live in their own topic', () => {
  const {context:c, db} = bot();
  const config = {GROUP_ID:'-1', ADMIN_ID:'10'};
  const admin = {user:'10', name:'Owner', username:'owner'};
  c.acceptEvent_(db, config, event(80, {...admin, command:'setup', thread:206}));
  c.acceptEvent_(db, config, event(81, {...admin, command:'setup', args:'deadlines', thread:400}));
  assert.equal(db.get('Settings','group:-1').thread, 206);
  assert.equal(db.get('Settings','group:-1').deadlineThread, 400);
  c.acceptEvent_(db, config, event(82, {...admin, command:'deadline', args:'18/12 Final report', thread:206}));
  assert.equal(db.get('ScheduledJobs','note:D1:new').payload.message_thread_id, 400);
});

test('/done finishes tasks out of order and only for their owner', () => {
  const {context:c, db, task} = bot();
  db.put('Tasks','T2',{...task, id:'T2', description:'Second', card:'502', createdAt:2});
  db.put('Tasks','T3',{...task, id:'T3', description:'Third', card:'503', createdAt:3});
  c.acceptEvent_(db, {}, event(90, {user:'10', name:'Owner', username:'owner', command:'done', args:'T3'}));
  assert.equal(db.get('Tasks','T3').status, 'open');
  assert.equal(db.get('ScheduledJobs','delete:u90'), undefined);
  c.acceptEvent_(db, {}, event(91, {command:'done', args:'t3'}));
  assert.equal(db.get('Tasks','T3').status, 'completed');
  assert.equal(db.get('Tasks','T2').status, 'open');
  assert.ok(jobs(db,'edit:T3:503').length);
  assert.ok(db.get('ScheduledJobs','delete:u91'));
  assert.match(db.get('ScheduledJobs','reply:u91').payload.text,/Third<\/code>|T3<\/code> Third done\. 2 left/);
  c.acceptEvent_(db, {}, event(92, {command:'done', args:'T100, T2'}));
  assert.equal(db.get('Tasks','T100').status, 'completed');
  assert.match(db.get('ScheduledJobs','reply:u92').payload.text,/All your tasks are done/);
});

test('in a forum topic a member’s /task is theirs, not the topic creator’s', () => {
  const {context:c, db} = bot();
  const config = {GROUP_ID:'-1', BOT_USERNAME:'capstone_bot', ADMIN_ID:'10'};
  db.put('Settings','group:-1',{active:true, thread:206, threads:[206]});
  const update = {update_id:95, message:{chat:{id:-1,type:'supergroup'}, message_id:300,
    from:{id:20, first_name:'John', username:'john'}, is_topic_message:true, message_thread_id:206,
    text:'/task@capstone_bot making dashboard',
    reply_to_message:{message_id:206, from:{id:10, first_name:'Owner'}, forum_topic_created:{name:'Tasks'}}}};
  const normalized = c.normalizeEvent_(update, config);
  assert.equal(normalized.sourceUser, '');
  c.acceptEvent_(db, config, normalized);
  assert.equal(db.get('Tasks','T1').owner, '20');
  assert.equal(db.get('Tasks','T1').description, 'making dashboard');
  // A member replying to a teammate's message with /task gets the task themselves.
  c.handleEvent_(db, event(96, {command:'task', args:'review slides', sourceUser:'10', sourceName:'Owner'}), monday);
  assert.equal(db.get('Tasks','T2').owner, '20');
});

test('/edit changes wording and/or due date in place; owner or admin only', () => {
  const {context:c, db} = bot();
  c.acceptEvent_(db, {}, event(100, {command:'edit', args:'T100 Model the full chassis | 18/12'}));
  let task = db.get('Tasks','T100');
  assert.equal(task.description, 'Model the full chassis');
  assert.equal(task.due, '2026-12-18');
  assert.ok(jobs(db,'edit:T100:500').length, 'same card edited');
  assert.ok(db.get('ScheduledJobs','delete:u100'));
  c.acceptEvent_(db, {}, event(101, {command:'edit', args:'T100 | 20/12'}));
  task = db.get('Tasks','T100');
  assert.equal(task.description, 'Model the full chassis');
  assert.equal(task.due, '2026-12-20');
  c.acceptEvent_(db, {}, event(102, {command:'edit', args:'T100 just words'}));
  assert.equal(db.get('Tasks','T100').due, '2026-12-20');
  db.put('Members','-1:30',{chat:'-1', user:'30', name:'Mary', role:'member'});
  c.acceptEvent_(db, {}, event(103, {user:'30', name:'Mary', username:'', command:'edit', args:'T100 hijack'}));
  assert.equal(db.get('Tasks','T100').description, 'just words');
  assert.equal(db.get('ScheduledJobs','delete:u103'), undefined);
  c.acceptEvent_(db, {}, event(104, {user:'10', name:'Owner', username:'owner', command:'edit', args:'T100 admin fix'}));
  assert.equal(db.get('Tasks','T100').description, 'admin fix');
});

test('tasks with their own due date ping the owner at 9 AM that day, once', () => {
  const {context:c, db, task} = bot();
  db.put('Tasks','T100',{...task, due:'2026-12-15'});          // Tuesday
  db.put('Tasks','T101',{...task, id:'T101', due:'2026-12-16', card:'501'});
  const tuesday8 = Date.parse('2026-12-15T00:30:00Z');        // 08:30 SGT
  const tuesday9 = Date.parse('2026-12-15T01:05:00Z');        // 09:05 SGT
  c.tickGroup_(db,'-1',tuesday8);
  assert.equal(jobs(db,'card:').length, 0);
  c.tickGroup_(db,'-1',tuesday9);
  c.tickGroup_(db,'-1',tuesday9 + 300000);
  const cards = jobs(db,'card:');
  assert.equal(cards.length, 1);
  assert.equal(cards[0][0], 'card:T100:2');
  assert.equal(cards[0][1].payload.disable_notification, false);
  assert.match(cards[0][1].payload.text,/⏰ <b>Due today<\/b>/);
  assert.match(cards[0][1].payload.text,/@john/);
  assert.ok(db.get('ScheduledJobs','delete:-1:500'), 'old card replaced');
  // Friday tasks are left to the check-in.
  const {context:c2, db:db2} = bot();
  c2.tickGroup_(db2,'-1',Date.parse('2026-12-11T01:05:00Z'));
  assert.equal(jobs(db2,'card:').length, 0);
});

test('deadline dates are found anywhere, with month names', () => {
  const {context:c, db} = bot();
  const today = '2026-12-09';
  for (const text of ['Final report 18/12','18 Dec Final report','Dec 18th: Final report',
    '18/12: Final report','Final report - 18 December 2026','2026-12-18 Final report']) {
    const {date, rest} = c.extractDate_(text, today);
    assert.equal(date, '2026-12-18', text);
    assert.equal(rest, 'Final report', text);
  }
  assert.equal(c.extractDate_('31/02 Bad', today).date, null);
  assert.equal(c.extractDate_('Final report', today).found, false);
  assert.equal(c.parseDate_('18 Dec', today), '2026-12-18');
  c.acceptEvent_(db, {}, event(110, {user:'10', name:'Owner', username:'owner', command:'deadline', args:'Final report 18 Dec'}));
  assert.equal(db.get('Deadlines','D1').title, 'Final report');
});
