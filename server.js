const express = require('express');
const path = require('path');
const db = require('./db');
const { launchLoginFlow, getSavedAuth } = require('./auth');
const poller = require('./poller');

const app = express();
const PORT = 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.flushHeaders();
  const send = (msg) => res.write(`data: ${msg}\n\n`);
  const auth = await getSavedAuth();
  send(JSON.stringify({ type: 'connected', data: { status: poller.getStatus(), auth: !!auth }, time: new Date().toISOString() }));
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 30000);
  poller.addListener(send);
  req.on('close', () => { clearInterval(heartbeat); poller.removeListener(send); });
});

app.get('/api/auth/status', async (req, res) => {
  const auth = await getSavedAuth();
  res.json({ authenticated: !!auth, traderId: auth?.traderId, capturedAt: auth?.capturedAt, endpoint: auth?.endpoint || null, cookieCount: auth?.cookies?.length || 0 });
});

app.post('/api/auth/login', async (req, res) => {
  const { traderId } = req.body;
  if (!traderId) return res.status(400).json({ error: 'traderId is required' });
  res.json({ message: 'Browser window opened. Please complete Zerodha login...' });
  launchLoginFlow(traderId, (authData) => { console.log('[SERVER] Login complete. Endpoint:', authData.endpoint); })
    .catch(err => console.error('[SERVER] Login error:', err.message));
});

app.post('/api/auth/logout', async (req, res) => {
  poller.stopPolling();
  await db.setState('auth', null);
  res.json({ message: 'Logged out and polling stopped.' });
});

app.post('/api/polling/start', async (req, res) => {
  const auth = await getSavedAuth();
  if (!auth) return res.status(401).json({ error: 'Not authenticated. Login first.' });
  const { traderId, intervalSeconds = 30 } = req.body;
  const id = traderId || auth.traderId;
  const interval = Math.max(10, parseInt(intervalSeconds)) * 1000;
  await poller.startPolling(id, interval);
  res.json({ message: `Polling started for ${id} every ${intervalSeconds}s` });
});

app.post('/api/polling/stop', (req, res) => { poller.stopPolling(); res.json({ message: 'Polling stopped.' }); });
app.get('/api/polling/status', (req, res) => { res.json(poller.getStatus()); });
app.post('/api/polling/poll-now', async (req, res) => { await poller.doPoll(); res.json({ message: 'Manual poll triggered.' }); });

app.get('/api/events', async (req, res) => {
  const { traderId, from, to, limit } = req.query;
  const auth = await getSavedAuth();
  const id = traderId || auth?.traderId;
  if (!id) return res.status(400).json({ error: 'No traderId' });
  const events = await db.getEvents(id, from, to, parseInt(limit) || 200);
  res.json(events);
});

app.get('/api/sessions', async (req, res) => {
  const { traderId } = req.query;
  const auth = await getSavedAuth();
  const id = traderId || auth?.traderId;
  if (!id) return res.status(400).json({ error: 'No traderId' });
  const sessions = await db.getSessions(id, 30);
  res.json(sessions);
});

app.get('/api/snapshots', async (req, res) => {
  const { traderId, limit } = req.query;
  const auth = await getSavedAuth();
  const id = traderId || auth?.traderId;
  if (!id) return res.status(400).json({ error: 'No traderId' });
  const snapshots = await db.getRecentSnapshots(id, parseInt(limit) || 50);
  res.json(snapshots.map(s => ({ ...s, raw_json: JSON.parse(s.raw_json) })));
});

app.get('/api/analytics', async (req, res) => {
  const { traderId, from, to } = req.query;
  const auth = await getSavedAuth();
  const id = traderId || auth?.traderId;
  if (!id) return res.status(400).json({ error: 'No traderId' });
  const data = await db.getAnalytics(id, from, to);
  res.json(data);
});

function buildDayRange(dateStr) {
  const day = dateStr || new Date().toISOString().slice(0, 10);
  return {
    day,
    from: `${day}T00:00:00`,
    to: `${day}T23:59:59`
  };
}

app.post('/api/trades/save', async (req, res) => {
  const { traderId, date } = req.body || {};
  const auth = await getSavedAuth();
  const id = traderId || auth?.traderId;
  if (!id) return res.status(400).json({ error: 'No traderId' });

  const { day, from, to } = buildDayRange(date);
  const events = await db.getEvents(id, from, to, 2000);
  const snapshots = await db.getSnapshotsInRange(id, from, to);

  let latestTrades = [];
  let totalPnl = 0;
  let totalUnbooked = 0;
  let totalBooked = 0;

  if (snapshots.length) {
    const last = snapshots[snapshots.length - 1];
    try {
      latestTrades = JSON.parse(last.raw_json) || [];
      totalPnl = last.total_pnl || 0;
      totalUnbooked = latestTrades.reduce((s, t) => s + (t.unbooked_pnl || 0), 0);
      totalBooked = latestTrades.reduce((s, t) => s + (t.booked_pnl || 0), 0);
    } catch {}
  }

  const summary = {
    traderId: id,
    date: day,
    savedAt: new Date().toISOString(),
    totals: { totalPnl, unrealisedPnl: totalUnbooked, realisedPnl: totalBooked },
    trades: latestTrades,
    events
  };

  await db.saveTradeDay(id, day, summary);
  res.json({ message: 'Saved trade day', day });
});

app.get('/api/trades/saved', async (req, res) => {
  const { traderId } = req.query;
  const auth = await getSavedAuth();
  const id = traderId || auth?.traderId;
  if (!id) return res.status(400).json({ error: 'No traderId' });
  const days = await db.getTradeDays(id);
  res.json(days);
});

app.get('/api/trades/saved/:id', async (req, res) => {
  const row = await db.getTradeDayById(req.params.id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(row);
});

app.get('/api/settings', async (req, res) => {
  const auth = await getSavedAuth();
  res.json({ traderId: auth?.traderId || '', pollInterval: 30 });
});

app.post('/api/settings/trader', async (req, res) => {
  const { traderId } = req.body;
  if (!traderId) return res.status(400).json({ error: 'traderId required' });
  const auth = await getSavedAuth();
  if (auth) { auth.traderId = traderId; await db.setState('auth', auth); }
  else { await db.setState('traderId', traderId); }
  res.json({ message: `Trader set to: ${traderId}` });
});

app.get('/', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'index.html')); });

app.listen(PORT, () => {
  console.log(`\n🚀 Sensibull Tracker running at http://localhost:${PORT}`);
  console.log(`📊 Open the dashboard in your browser to get started.\n`);
});
