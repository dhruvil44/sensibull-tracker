const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, 'sensibull_tracker.db');

let db = null;
let SQL = null;

async function getDb() {
  if (db) return db;

  SQL = await initSqlJs();

  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  initSchema();
  return db;
}

function saveDb() {
  if (!db) return;
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

// Auto-save every 10 seconds
setInterval(saveDb, 10000);
process.on('exit', saveDb);
process.on('SIGINT', () => { saveDb(); process.exit(); });

function initSchema() {
  db.run(`
    CREATE TABLE IF NOT EXISTS position_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trader_id TEXT NOT NULL,
      snapshot_time TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      total_pnl REAL,
      position_count INTEGER
    );

    CREATE TABLE IF NOT EXISTS position_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trader_id TEXT NOT NULL,
      event_time TEXT NOT NULL,
      event_type TEXT NOT NULL,
      instrument TEXT NOT NULL,
      symbol TEXT,
      option_type TEXT,
      strike REAL,
      expiry TEXT,
      quantity_before INTEGER,
      quantity_after INTEGER,
      avg_price_before REAL,
      avg_price_after REAL,
      ltp REAL,
      pnl REAL,
      pnl_change REAL,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS trading_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trader_id TEXT NOT NULL,
      session_start TEXT NOT NULL,
      session_end TEXT,
      peak_pnl REAL DEFAULT 0,
      final_pnl REAL DEFAULT 0,
      total_trades INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS saved_trade_days (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trader_id TEXT NOT NULL,
      trade_date TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      summary_json TEXT NOT NULL
    );
  `);
}

// ─── Helpers ──────────────────────────────────────────────────────────────
function run(sql, params = []) {
  db.run(sql, params);
  saveDb();
}

function query(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function queryOne(sql, params = []) {
  return query(sql, params)[0] || null;
}

// ─── State ────────────────────────────────────────────────────────────────
async function setState(key, value) {
  await getDb();
  run(
    `INSERT OR REPLACE INTO app_state (key, value, updated_at) VALUES (?, ?, ?)`,
    [key, JSON.stringify(value), new Date().toISOString()]
  );
}

async function getState(key) {
  await getDb();
  const row = queryOne('SELECT value FROM app_state WHERE key = ?', [key]);
  return row ? JSON.parse(row.value) : null;
}

// ─── Snapshots ────────────────────────────────────────────────────────────
async function saveSnapshot(traderId, rawJson, totalPnl, positionCount) {
  await getDb();
  run(
    `INSERT INTO position_snapshots (trader_id, snapshot_time, raw_json, total_pnl, position_count) VALUES (?, ?, ?, ?, ?)`,
    [traderId, new Date().toISOString(), JSON.stringify(rawJson), totalPnl, positionCount]
  );
}

async function getRecentSnapshots(traderId, limit = 100) {
  await getDb();
  return query(
    `SELECT * FROM position_snapshots WHERE trader_id = ? ORDER BY snapshot_time DESC LIMIT ?`,
    [traderId, limit]
  );
}

async function getSnapshotsInRange(traderId, fromDate, toDate) {
  await getDb();
  let sql = `SELECT * FROM position_snapshots WHERE trader_id = ?`;
  const params = [traderId];
  if (fromDate) { sql += ` AND snapshot_time >= ?`; params.push(fromDate); }
  if (toDate)   { sql += ` AND snapshot_time <= ?`; params.push(toDate); }
  sql += ` ORDER BY snapshot_time ASC`;
  return query(sql, params);
}

// ─── Events ───────────────────────────────────────────────────────────────
async function saveEvent(event) {
  await getDb();
  run(`
    INSERT INTO position_events (
      trader_id, event_time, event_type, instrument, symbol,
      option_type, strike, expiry,
      quantity_before, quantity_after,
      avg_price_before, avg_price_after,
      ltp, pnl, pnl_change, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      event.trader_id, new Date().toISOString(), event.event_type,
      event.instrument || '', event.symbol || '',
      event.option_type || '', event.strike || null, event.expiry || '',
      event.quantity_before || null, event.quantity_after || null,
      event.avg_price_before || null, event.avg_price_after || null,
      event.ltp || null, event.pnl || null, event.pnl_change || null,
      event.notes || ''
    ]
  );
}

async function getEvents(traderId, fromDate, toDate, limit = 500) {
  await getDb();
  let sql = `SELECT * FROM position_events WHERE trader_id = ?`;
  const params = [traderId];
  if (fromDate) { sql += ` AND event_time >= ?`; params.push(fromDate); }
  if (toDate)   { sql += ` AND event_time <= ?`; params.push(toDate); }
  sql += ` ORDER BY event_time DESC LIMIT ?`;
  params.push(limit);
  return query(sql, params);
}

// ─── Sessions ─────────────────────────────────────────────────────────────
async function startSession(traderId) {
  await getDb();
  const open = queryOne(
    `SELECT * FROM trading_sessions WHERE trader_id = ? AND session_end IS NULL`,
    [traderId]
  );
  if (open) return open.id;
  run(
    `INSERT INTO trading_sessions (trader_id, session_start) VALUES (?, ?)`,
    [traderId, new Date().toISOString()]
  );
  const row = queryOne(
    `SELECT id FROM trading_sessions WHERE trader_id = ? ORDER BY id DESC LIMIT 1`,
    [traderId]
  );
  return row?.id;
}

async function endSession(traderId, finalPnl) {
  await getDb();
  run(
    `UPDATE trading_sessions SET session_end = ?, final_pnl = ? WHERE trader_id = ? AND session_end IS NULL`,
    [new Date().toISOString(), finalPnl, traderId]
  );
}

async function updateSessionStats(traderId, pnl) {
  await getDb();
  run(
    `UPDATE trading_sessions SET peak_pnl = MAX(peak_pnl, ?), total_trades = total_trades + 1 WHERE trader_id = ? AND session_end IS NULL`,
    [pnl, traderId]
  );
}

async function getSessions(traderId, limit = 30) {
  await getDb();
  return query(
    `SELECT * FROM trading_sessions WHERE trader_id = ? ORDER BY session_start DESC LIMIT ?`,
    [traderId, limit]
  );
}

// ─── Analytics ────────────────────────────────────────────────────────────
async function getAnalytics(traderId, fromDate, toDate) {
  await getDb();
  let evSql = `SELECT * FROM position_events WHERE trader_id = ?`;
  const evParams = [traderId];
  if (fromDate) { evSql += ` AND event_time >= ?`; evParams.push(fromDate); }
  if (toDate)   { evSql += ` AND event_time <= ?`; evParams.push(toDate); }
  evSql += ` ORDER BY event_time DESC`;

  let seSql = `SELECT * FROM trading_sessions WHERE trader_id = ?`;
  const seParams = [traderId];
  if (fromDate) { seSql += ` AND session_start >= ?`; seParams.push(fromDate); }
  seSql += ` ORDER BY session_start DESC`;

  return {
    events: query(evSql, evParams),
    sessions: query(seSql, seParams)
  };
}

module.exports = {
  getDb, setState, getState,
  saveSnapshot, getRecentSnapshots,
  saveEvent, getEvents,
  startSession, endSession, updateSessionStats, getSessions,
  getAnalytics,
  saveTradeDay, getTradeDays, getTradeDayById,
  getSnapshotsInRange
};

// ── Saved trade days ────────────────────────────────────────────────────────────
async function saveTradeDay(traderId, tradeDate, summary) {
  await getDb();
  run(
    `INSERT INTO saved_trade_days (trader_id, trade_date, saved_at, summary_json) VALUES (?, ?, ?, ?)`,
    [traderId, tradeDate, new Date().toISOString(), JSON.stringify(summary)]
  );
}

async function getTradeDays(traderId) {
  await getDb();
  return query(
    `SELECT id, trader_id, trade_date, saved_at FROM saved_trade_days WHERE trader_id = ? ORDER BY trade_date DESC, saved_at DESC`,
    [traderId]
  );
}

async function getTradeDayById(id) {
  await getDb();
  const row = queryOne(`SELECT * FROM saved_trade_days WHERE id = ?`, [id]);
  if (!row) return null;
  return { ...row, summary: JSON.parse(row.summary_json) };
}
