// Concatenates the modules into dist/Code.gs for pasting into the Apps Script editor.
const {readFileSync, writeFileSync, mkdirSync} = require('node:fs');
const {join} = require('node:path');
const order = ['Store.js','Domain.js','Telegram.js','Handlers.js','Scheduler.js','Entry.js'];
const root = join(__dirname, '..');
mkdirSync(join(root, 'dist'), {recursive:true});
const code = order.map(file => '// ---- ' + file + ' ----\n' +
  readFileSync(join(root, 'src', file), 'utf8').trimEnd() + '\n').join('\n');
writeFileSync(join(root, 'dist', 'Code.gs'), code);
console.log('Wrote dist/Code.gs (' + code.split('\n').length + ' lines)');
