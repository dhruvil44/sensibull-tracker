const axios = require('axios');
const { getSavedAuth, buildCookieHeader } = require('./auth');
const db = require('./db');

let pollTimer = null;
let lastPositions = {};
let isFirstPoll = true;
let activeSessionId = null;
let pollInterval = 30000;
let currentTraderId = null;

// ── SSE broadcast ──────────────────────────────────────────────────────────
const listeners = new Set();
function addListener(fn) { listeners.add(fn); }
function removeListener(fn) { listeners.delete(fn); }
function broadcast(type, data) {
  const msg = JSON.stringify({ type, data, time: new Date().toISOString() });
  listeners.forEach(fn => fn(msg));
}

// ── Polling control ────────────────────────────────────────────────────────
async function startPolling(traderId, intervalMs = 30000) {
  if (pollTimer) clearInterval(pollTimer);
  pollInterval = intervalMs;
  currentTraderId = traderId;
  isFirstPoll = true;
  lastPositions = {};
  console.log(`[POLLER] Starting polling for trader: ${traderId} every ${intervalMs / 1000}s`);
  await doPoll();
  pollTimer = setInterval(doPoll, intervalMs);
  broadcast('status', { polling: true, traderId, interval: intervalMs });
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  broadcast('status', { polling: false });
  console.log('[POLLER] Polling stopped.');
}

function getStatus() {
  return {
    polling: !!pollTimer,
    traderId: currentTraderId,
    interval: pollInterval,
    lastPositionCount: Object.keys(lastPositions).length,
    hasPositions: Object.keys(lastPositions).length > 0
  };
}

// ── Main poll ──────────────────────────────────────────────────────────────
async function doPoll() {
  const auth = await getSavedAuth();
  if (!auth) {
    broadcast('error', { message: 'Not authenticated. Please login first.' });
    return;
  }

  const traderId = currentTraderId || auth.traderId;

  try {
    const { trades, meta, groups } = await fetchPositions(auth, traderId);

    if (!trades || trades.length === 0) {
      broadcast('poll', { status: 'no_data', traderId, time: new Date().toISOString() });
      await handleNoPositions(traderId);
      return;
    }

    const totalPnl = meta.total_profit || trades.reduce((sum, p) => sum + (p.pnl || 0), 0);
    await db.saveSnapshot(traderId, trades, totalPnl, trades.length);

    processPositions(traderId, trades);

    broadcast('poll', {
      status: 'ok',
      traderId,
      count: trades.length,
      totalPnl,
      positions: trades,
      groups,   // grouped by underlying+expiry for the UI
      roi: meta.roi,
      totalCapital: meta.total_capital,
      time: new Date().toISOString()
    });

  } catch (err) {
    console.error('[POLLER] Error:', err.message);
    broadcast('error', { message: err.message });
    if (err.response?.status === 401 || err.response?.status === 403) {
      broadcast('auth_expired', { message: 'Session expired. Please re-login.' });
      stopPolling();
    }
  }
}

// ── Fetch & parse ──────────────────────────────────────────────────────────
async function fetchPositions(auth, traderId) {
  const cookieHeader = buildCookieHeader(auth.cookies);
  const headers = {
    'Cookie': cookieHeader,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': `https://web.sensibull.com/verified-pnl/${traderId}/live-positions`,
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-site',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Origin': 'https://web.sensibull.com',
  };

  // Oxide endpoint is the KNOWN WORKING one — always first, never overridden by intercepted endpoints
  const endpointsToTry = [
    `https://oxide.sensibull.com/v1/compute/verified_by_sensibull/live_positions/snapshot/${traderId}`,
    `https://oxide.sensibull.com/v2/compute/verified_by_sensibull/live_positions/snapshot/${traderId}`,
  ];

  for (const endpoint of endpointsToTry) {
    try {
      const response = await axios.get(endpoint, { headers, timeout: 15000 });
      if (response.status === 200 && response.data) {
        console.log(`[POLLER] ✅ Got data from: ${endpoint}`);
        // Only save back if it's the oxide endpoint (don't persist intercepted junk endpoints)
        if (endpoint.includes('oxide.sensibull.com')) {
          const currentAuth = await getSavedAuth();
          if (currentAuth && currentAuth.endpoint !== endpoint) {
            currentAuth.endpoint = endpoint;
            await db.setState('auth', currentAuth);
          }
        }
        return parseResponse(response.data);
      }
    } catch (err) {
      if (err.response?.status === 404) { console.log(`[POLLER] 404: ${endpoint}`); continue; }
      if (err.response?.status === 401 || err.response?.status === 403) throw err;
      console.log(`[POLLER] Failed ${endpoint}: ${err.message}`);
    }
  }

  console.log('[POLLER] No endpoint returned usable data.');
  return { trades: [], meta: {}, groups: [] };
}

// ── Parse Sensibull response ───────────────────────────────────────────────
// Shape: { payload: { position_snapshot_data: {
//   total_profit, roi, total_capital,
//   data: [{ underlying_price, trading_symbol, total_profit, total_decay, trades: [...] }]
// }}}
function parseResponse(raw) {
  const snapshot = raw?.payload?.position_snapshot_data;
  if (!snapshot) {
    console.log('[POLLER] ⚠️  Unexpected response shape:', JSON.stringify(raw).slice(0, 300));
    return { trades: [], meta: {}, groups: [] };
  }

  const meta = {
    total_profit: snapshot.total_profit,
    roi: snapshot.roi,
    total_capital: snapshot.total_capital,
    created_at: snapshot.created_at
  };

  const trades = [];
  const groups = [];   // richer grouped structure for UI

  for (const underlying of (snapshot.data || [])) {
    const groupTrades = [];
    for (const trade of (underlying.trades || [])) {
      const normalized = normalizeTrade(trade, underlying);
      trades.push(normalized);
      groupTrades.push(normalized);
    }

    // Group by underlying symbol + expiry (expiry can vary within one underlying block)
    // Build sub-groups by expiry
    const byExpiry = {};
    for (const t of groupTrades) {
      const key = t.expiry || 'Unknown';
      if (!byExpiry[key]) byExpiry[key] = [];
      byExpiry[key].push(t);
    }

    for (const [expiry, expiryTrades] of Object.entries(byExpiry)) {
      const groupPnl = expiryTrades.reduce((s, t) => s + t.pnl, 0);
      const groupUnbooked = expiryTrades.reduce((s, t) => s + t.unbooked_pnl, 0);
      const groupBooked = expiryTrades.reduce((s, t) => s + t.booked_pnl, 0);
      groups.push({
        underlying: underlying.trading_symbol,
        underlying_price: underlying.underlying_price,
        expiry,
        total_profit: groupPnl,
        unbooked_pnl: groupUnbooked,
        booked_pnl: groupBooked,
        trades: expiryTrades
      });
    }
  }

  console.log(`[POLLER] Parsed ${trades.length} trade(s) in ${groups.length} group(s)`);
  return { trades, meta, groups };
}

// ── Normalize a single trade ───────────────────────────────────────────────
function normalizeTrade(trade, underlying) {
  const info = trade.instrument_info || {};
  const pnl = (trade.unbooked_pnl || 0) + (trade.booked_profit_loss || 0);
  const optionType = info.instrument_type === 'Put' ? 'PE'
    : info.instrument_type === 'Call' ? 'CE'
    : info.instrument_type === 'Future' ? 'FUT'
    : info.instrument_type || '';

  return {
    instrument: trade.trading_symbol || 'UNKNOWN',
    symbol: underlying?.trading_symbol || trade.trading_symbol || '',
    option_type: optionType,
    strike: info.strike || null,
    expiry: info.expiry || '',
    lot_size: info.lot_size || null,
    exchange: info.exchange || '',
    is_weekly: info.is_weekly || false,
    quantity: trade.quantity || 0,
    avg_price: trade.average_price || 0,
    ltp: trade.last_price || 0,
    pnl,
    unbooked_pnl: trade.unbooked_pnl || 0,
    booked_pnl: trade.booked_profit_loss || 0,
    product: trade.product || '',
    underlying_price: underlying?.underlying_price || null,
    _raw: trade
  };
}

// ── Diff positions & log events ────────────────────────────────────────────
function processPositions(traderId, trades) {
  const current = {};
  for (const t of trades) current[t.instrument] = t;

  const currentKeys = new Set(Object.keys(current));
  const previousKeys = new Set(Object.keys(lastPositions));
  const events = [];

  if (isFirstPoll) {
    if (currentKeys.size > 0) {
      activeSessionId = db.startSession(traderId);
      for (const key of currentKeys) {
        const t = current[key];
        events.push({
          trader_id: traderId,
          event_type: 'OPENED',
          ...tradeToEvent(t),
          notes: `Entered ${t.quantity} qty @ avg ₹${t.avg_price?.toFixed(2)}`
        });
      }
    }
    isFirstPoll = false;
  } else {
    // New positions opened
    for (const key of currentKeys) {
      if (!previousKeys.has(key)) {
        if (!activeSessionId) activeSessionId = db.startSession(traderId);
        const t = current[key];
        events.push({
          trader_id: traderId,
          event_type: 'OPENED',
          ...tradeToEvent(t),
          notes: `Entered ${t.quantity} qty @ avg ₹${t.avg_price?.toFixed(2)}`
        });
      }
    }

    // Positions fully exited
    for (const key of previousKeys) {
      if (!currentKeys.has(key)) {
        const prev = lastPositions[key];
        events.push({
          trader_id: traderId,
          event_type: 'EXITED',
          ...tradeToEvent(prev),
          quantity_before: prev.quantity,
          quantity_after: 0,
          notes: `EXITED full position of ${prev.quantity} qty | Realised PnL: ₹${prev.booked_pnl?.toFixed(2) ?? prev.pnl?.toFixed(2)}`
        });
      }
    }

    // Quantity or PnL changes
    for (const key of currentKeys) {
      if (previousKeys.has(key)) {
        const prev = lastPositions[key];
        const curr = current[key];
        const qtyDiff = curr.quantity - prev.quantity;

        if (qtyDiff !== 0) {
          const prevAbs = Math.abs(prev.quantity || 0);
          const currAbs = Math.abs(curr.quantity || 0);
          const prevSign = prev.quantity === 0 ? 0 : (prev.quantity > 0 ? 1 : -1);
          const currSign = curr.quantity === 0 ? 0 : (curr.quantity > 0 ? 1 : -1);

          const isSameSide = prevSign === 0 || currSign === 0 || prevSign === currSign;
          const increased = currAbs > prevAbs;

          if (isSameSide && increased) {
            const addedQty = currAbs - prevAbs;
            events.push({
              trader_id: traderId,
              event_type: 'ADDED',
              ...tradeToEvent(curr),
              quantity_before: prev.quantity,
              quantity_after: curr.quantity,
              avg_price_before: prev.avg_price,
              notes: `ADDED ${addedQty} qty | Total: ${currAbs} | New avg ₹${curr.avg_price?.toFixed(2)}`
            });
          } else {
            const exitQty = Math.max(prevAbs - currAbs, 0);
            events.push({
              trader_id: traderId,
              event_type: 'PARTIAL_EXIT',
              ...tradeToEvent(curr),
              quantity_before: prev.quantity,
              quantity_after: curr.quantity,
              avg_price_before: prev.avg_price,
              notes: `PARTIAL EXIT ${exitQty} qty | Remaining: ${currAbs} | Realised PnL: ₹${curr.booked_pnl?.toFixed(2)}`
            });
          }
        }
      }
    }
  }

  // All positions gone
  if (previousKeys.size > 0 && currentKeys.size === 0) {
    const finalPnl = [...previousKeys].reduce((sum, k) => sum + (lastPositions[k]?.pnl || 0), 0);
    db.endSession(traderId, finalPnl);
    activeSessionId = null;
    events.push({
      trader_id: traderId,
      event_type: 'SESSION_END',
      instrument: 'ALL',
      pnl: finalPnl,
      notes: `Session closed | Total PnL: ₹${finalPnl?.toFixed(2)}`
    });
  }

  for (const event of events) {
    db.saveEvent(event);
    if (activeSessionId && event.pnl) db.updateSessionStats(traderId, event.pnl);
    broadcast('event', event);
    console.log(`[POLLER] EVENT: ${event.event_type} | ${event.instrument} | ${event.notes}`);
  }

  lastPositions = current;
}

function tradeToEvent(t) {
  return {
    instrument: t.instrument,
    symbol: t.symbol,
    option_type: t.option_type,
    strike: t.strike,
    expiry: t.expiry,
    quantity_after: t.quantity,
    avg_price_after: t.avg_price,
    ltp: t.ltp,
    pnl: t.pnl,
    pnl_change: null
  };
}

async function handleNoPositions(traderId) {
  if (Object.keys(lastPositions).length > 0) {
    const finalPnl = Object.values(lastPositions).reduce((sum, p) => sum + (p.pnl || 0), 0);
    await db.endSession(traderId, finalPnl);
    await db.saveEvent({
      trader_id: traderId,
      event_type: 'SESSION_END',
      instrument: 'ALL',
      pnl: finalPnl,
      notes: `Session closed | Total PnL: ₹${finalPnl?.toFixed(2)}`
    });
    activeSessionId = null;
    broadcast('event', { event_type: 'SESSION_END', traderId });
  }
  lastPositions = {};
}

module.exports = { startPolling, stopPolling, getStatus, addListener, removeListener, doPoll };
