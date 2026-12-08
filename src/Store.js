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
