'use strict';
/* Keeps every record in one SQLite database, stored by Safari on this phone only.
   Each change is written to the phone's storage before the app reports it as saved.
   The database has the same layout as the Mac app's file, so backups open in either. */
const TABLES = ['landlords', 'properties', 'tenants', 'tenancies', 'charges', 'payments', 'expenses', 'payouts', 'compliance', 'jobs'];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS landlords(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, email TEXT, address TEXT,
  fee_pct REAL NOT NULL DEFAULT 10, notes TEXT);
CREATE TABLE IF NOT EXISTS properties(
  id INTEGER PRIMARY KEY, landlord_id INTEGER NOT NULL REFERENCES landlords(id),
  address TEXT NOT NULL, postcode TEXT, ptype TEXT, bedrooms INTEGER, notes TEXT);
CREATE TABLE IF NOT EXISTS tenants(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, email TEXT, notes TEXT);
CREATE TABLE IF NOT EXISTS tenancies(
  id INTEGER PRIMARY KEY, property_id INTEGER NOT NULL REFERENCES properties(id),
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  start_date TEXT NOT NULL, end_date TEXT, rent INTEGER NOT NULL, frequency TEXT NOT NULL,
  deposit INTEGER NOT NULL DEFAULT 0, deposit_scheme TEXT, deposit_ref TEXT,
  deposit_protected TEXT, notes TEXT);
CREATE TABLE IF NOT EXISTS charges(
  id INTEGER PRIMARY KEY, tenancy_id INTEGER NOT NULL REFERENCES tenancies(id),
  due_date TEXT NOT NULL, amount INTEGER NOT NULL, description TEXT, auto INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS payments(
  id INTEGER PRIMARY KEY, tenancy_id INTEGER NOT NULL REFERENCES tenancies(id),
  pay_date TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT, reference TEXT,
  fee INTEGER NOT NULL DEFAULT 0, fee_vat INTEGER NOT NULL DEFAULT 0, notes TEXT);
CREATE TABLE IF NOT EXISTS expenses(
  id INTEGER PRIMARY KEY, property_id INTEGER NOT NULL REFERENCES properties(id),
  exp_date TEXT NOT NULL, category TEXT, supplier TEXT, description TEXT,
  amount INTEGER NOT NULL, vat INTEGER NOT NULL DEFAULT 0, invoice_ref TEXT);
CREATE TABLE IF NOT EXISTS payouts(
  id INTEGER PRIMARY KEY, landlord_id INTEGER NOT NULL REFERENCES landlords(id),
  pay_date TEXT NOT NULL, amount INTEGER NOT NULL, reference TEXT, notes TEXT);
CREATE TABLE IF NOT EXISTS compliance(
  id INTEGER PRIMARY KEY, property_id INTEGER NOT NULL REFERENCES properties(id),
  ctype TEXT NOT NULL, issued TEXT, expires TEXT, reference TEXT, notes TEXT);
CREATE TABLE IF NOT EXISTS jobs(
  id INTEGER PRIMARY KEY, property_id INTEGER NOT NULL REFERENCES properties(id),
  reported TEXT NOT NULL, description TEXT NOT NULL, contractor TEXT, priority TEXT,
  status TEXT, completed TEXT, notes TEXT);
CREATE INDEX IF NOT EXISTS ix_prop_ll ON properties(landlord_id);
CREATE INDEX IF NOT EXISTS ix_tcy_prop ON tenancies(property_id, start_date);
CREATE INDEX IF NOT EXISTS ix_tcy_ten ON tenancies(tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_chg_auto ON charges(tenancy_id, due_date) WHERE auto=1;
CREATE INDEX IF NOT EXISTS ix_chg ON charges(tenancy_id, due_date, amount);
CREATE INDEX IF NOT EXISTS ix_chg_date ON charges(due_date);
CREATE INDEX IF NOT EXISTS ix_pay ON payments(tenancy_id, pay_date);
CREATE INDEX IF NOT EXISTS ix_pay_date ON payments(pay_date);
CREATE INDEX IF NOT EXISTS ix_exp ON expenses(property_id, exp_date);
CREATE INDEX IF NOT EXISTS ix_exp_date ON expenses(exp_date);
CREATE INDEX IF NOT EXISTS ix_out ON payouts(landlord_id, pay_date);
CREATE INDEX IF NOT EXISTS ix_comp ON compliance(property_id, ctype, expires);
CREATE INDEX IF NOT EXISTS ix_jobs ON jobs(property_id, status);
CREATE VIEW IF NOT EXISTS v_tenancy AS
  SELECT t.id, t.property_id, t.tenant_id, p.landlord_id,
    p.address || COALESCE(', ' || p.postcode, '') AS property, tn.name AS tenant, tn.phone AS phone,
    COALESCE((SELECT SUM(amount) FROM charges c WHERE c.tenancy_id=t.id AND c.due_date<=date('now','localtime')),0) AS charged,
    COALESCE((SELECT SUM(amount) FROM payments m WHERE m.tenancy_id=t.id),0) AS paid,
    (t.start_date<=date('now','localtime') AND (t.end_date IS NULL OR t.end_date>=date('now','localtime'))) AS active
  FROM tenancies t JOIN properties p ON p.id=t.property_id JOIN tenants tn ON tn.id=t.tenant_id;
CREATE VIEW IF NOT EXISTS v_landlord_balance AS
  SELECT l.id,
    COALESCE((SELECT SUM(m.amount-m.fee-m.fee_vat) FROM payments m JOIN tenancies t ON t.id=m.tenancy_id
              JOIN properties p ON p.id=t.property_id WHERE p.landlord_id=l.id),0)
  - COALESCE((SELECT SUM(e.amount) FROM expenses e JOIN properties p ON p.id=e.property_id
              WHERE p.landlord_id=l.id),0)
  - COALESCE((SELECT SUM(o.amount) FROM payouts o WHERE o.landlord_id=l.id),0) AS balance
  FROM landlords l;
`;
const PhoneStore = (() => {
  let SQL, db, disk, candidate = null, saved = null, queue = Promise.resolve();

  const wait = r => new Promise((yes, no) => { r.onsuccess = () => yes(r.result); r.onerror = () => no(r.error); });
  const read = key => wait(disk.transaction('files').objectStore('files').get(key));
  const write = changes => new Promise((yes, no) => {      // all changes land together, or none do
    const t = disk.transaction('files', 'readwrite', {durability: 'strict'}), s = t.objectStore('files');
    for (const [key, value] of Object.entries(changes)) value ? s.put(value, key) : s.delete(key);
    t.oncomplete = () => yes();
    t.onabort = t.onerror = () => no(new Error('This phone could not save the change. Free up some storage space and try again.'));
  });

  function open(bytes) {
    const d = bytes ? new SQL.Database(bytes) : new SQL.Database();
    d.run('PRAGMA foreign_keys=ON');
    return d;
  }
  function rows(d, sql, args = []) {
    const st = d.prepare(sql);
    try {
      st.bind(args);
      const out = [];
      while (st.step()) out.push(st.getAsObject());
      return out;
    } finally { st.free(); }
  }
  function use(bytes) {
    if (db) db.close();
    db = open(bytes);
    db.run(SCHEMA);
    saved = bytes;
  }
  async function persist(extra = {}) {
    const bytes = db.export();
    db.run('PRAGMA foreign_keys=ON');                      // exporting resets this
    try { await write({...extra, live: bytes}); } catch (e) { use(saved); throw e; }
    saved = bytes;
  }

  async function start() {
    // Only one window may use the records at a time, so that two can never overwrite each other.
    if (navigator.locks) await new Promise((yes, no) => {
      const late = setTimeout(() => no(new Error('The app is already open in another window. Close that one, then reopen this.')), 4000);
      navigator.locks.request('lettings-records', () => { clearTimeout(late); yes(); return new Promise(() => {}); });
    });
    const ask = indexedDB.open('lettings-manager', 1);
    ask.onupgradeneeded = () => ask.result.createObjectStore('files');
    [SQL, disk] = await Promise.all([initSqlJs({locateFile: f => f}), wait(ask)]);
    use(await read('live') || null);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  function transaction(statements) {
    db.run('BEGIN');
    try {
      for (const s of statements) rows(db, s.sql, s.args || []);
      const id = rows(db, 'SELECT last_insert_rowid() AS id')[0].id;
      db.run('COMMIT');
      return id;
    } catch (e) {
      try { db.run('ROLLBACK'); } catch {}
      throw e;
    }
  }

  const choose = () => new Promise(yes => {
    const input = document.createElement('input');
    input.type = 'file';
    input.hidden = true;
    document.body.append(input);
    input.onchange = () => { yes(input.files[0] || null); input.remove(); };
    input.oncancel = () => { yes(null); input.remove(); };
    input.click();
  });

  /* Checks a chosen file thoroughly before anything is replaced. */
  function check(bytes) {
    const wrong = new Error("That file isn't a Lettings Manager backup.");
    if (new TextDecoder().decode(bytes.slice(0, 15)) !== 'SQLite format 3') throw wrong;
    bytes[18] = bytes[19] = 1;                             // the Mac marks its files for a mode browsers can't open
    const damaged = new Error('That backup is damaged, so it was not imported. Make a new backup and try again.');
    let d;
    try {
      let names;
      try { d = open(bytes); names = rows(d, "SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name); } catch { throw damaged; }
      if (!TABLES.every(t => names.includes(t))) throw wrong;
      try {
        if (rows(d, 'PRAGMA integrity_check')[0].integrity_check !== 'ok' || rows(d, 'PRAGMA foreign_key_check').length) throw damaged;
        d.run(SCHEMA);
        const counts = Object.fromEntries(TABLES.map(t => [t, rows(d, `SELECT COUNT(*) AS n FROM ${t}`)[0].n]));
        const latestPayment = rows(d, 'SELECT MAX(pay_date) AS d FROM payments')[0].d;
        candidate = d.export();
        return {counts, latestPayment};
      } catch { throw damaged; }
    } finally { if (d) d.close(); }
  }

  /* Opens the iPhone's share sheet, or downloads the file where sharing isn't available. */
  async function share(name, content, type) {
    const file = new File([content], name, {type});
    if (navigator.canShare && navigator.canShare({files: [file]})) {
      try { await navigator.share({files: [file]}); return true; } catch (e) { if (e.name === 'AbortError') return false; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    return true;
  }

  const OPS = {
    query: r => rows(db, r.sql, r.args),
    transaction: async r => { const id = transaction(r.statements); await persist(); return id; },
    chooseImport: async () => { const f = await choose(); return f ? check(new Uint8Array(await f.arrayBuffer())) : null; },
    commitImport: async () => {
      if (!candidate) throw new Error('Choose a backup file first.');
      const before = db.export();
      await write({live: candidate, before});
      use(candidate);
      candidate = null;
      return true;
    },
    canUndoImport: async () => !!(await read('before')),
    undoImport: async () => {
      const before = await read('before');
      if (!before) throw new Error('There is no import to undo.');
      await write({live: before, before: null});
      use(before);
      return true;
    },
    shareBackup: r => share(r.name, saved || db.export(), 'application/octet-stream'),
    shareText: r => share(r.name, r.text, 'text/csv'),
    openLink: r => { if (/^(tel|sms|mailto):/.test(r.url)) location.href = r.url; return true; },
  };
  const ready = navigator.standalone === false ? new Promise(() => {}) : start();   // Safari only shows the install steps
  // Changes run strictly one after another; choosing or sharing a file must start straight from the tap.
  return (op, data) => {
    if (['chooseImport', 'shareBackup', 'shareText', 'openLink'].includes(op)) return OPS[op](data);
    const job = queue.then(() => ready).then(() => OPS[op](data));
    queue = job.catch(() => {});
    return job;
  };
})();
