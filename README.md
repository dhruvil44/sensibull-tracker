# Sensibull Tracker 📈

Track verified Sensibull trader live positions in real time. Logs every position change, PnL update, and session — persisted to SQLite for monthly analysis.

---

## Quick Start

### 1. Install dependencies
```bash
cd sensibull-tracker
npm install
```

### 2. Start the server
```bash
npm start
```

### 3. Open the dashboard
```
http://localhost:3000
```

---

## Setup Flow (in the dashboard)

1. **Go to Setup & Login** (sidebar)
2. Enter the **Sensibull Trader ID** you want to track  
   - Extract it from the URL: `web.sensibull.com/verified-pnl/`**`successful-gazelle`**`/live-positions`
3. Click **Open Login Window**
4. A Chrome browser will open — **log in with your Zerodha credentials**
5. After login, the browser auto-navigates to the trader's live positions page and sniffs the API endpoint
6. Come back to the dashboard and click **▶ Start Polling**

---

## How It Works

```
Your Browser (Dashboard)
        │
        ▼
  Express Server (port 3000)
        │
        ├── Auth: Puppeteer launches Chrome → Zerodha OAuth → captures cookies + API endpoint
        │
        ├── Poller: Every N seconds → calls Sensibull API with your session cookies
        │           → diffs positions against previous state
        │           → generates events (OPENED / CLOSED / INCREASED / DECREASED / PNL_CHANGE)
        │
        └── Storage: SQLite (sensibull_tracker.db)
                    → position_events  (all changes, timestamped)
                    → position_snapshots (raw API responses)
                    → trading_sessions (session-level PnL summary)
```

---

## Features

| Feature | Details |
|---|---|
| **Real-time polling** | Configurable interval (min 10s, default 30s) |
| **Change detection** | Diffs every poll — logs new, closed, increased, decreased positions |
| **PnL tracking** | Per-position and session-level PnL logged |
| **Session tracking** | Auto-detects when trading day starts/ends |
| **Persistent storage** | SQLite DB survives restarts |
| **Event log** | Filterable by date range and event type |
| **Analytics** | 30-day win rate, peak PnL, instrument frequency |
| **Live dashboard** | Real-time updates via Server-Sent Events |

---

## Database

The SQLite file is `sensibull_tracker.db` in the project folder.  
You can query it directly with any SQLite browser for advanced analysis.

```sql
-- Example: All sessions with PnL
SELECT session_start, session_end, final_pnl, peak_pnl
FROM trading_sessions
ORDER BY session_start DESC;

-- Example: All OPENED events this month
SELECT event_time, instrument, quantity_after, avg_price_after, pnl
FROM position_events
WHERE event_type = 'OPENED'
  AND event_time >= date('now', '-30 days');
```

---

## Notes

- Sensibull sessions typically expire after ~24h. Re-login if polling stops working.
- The app sniffs the exact API endpoint during login by intercepting network requests in the Puppeteer browser.
- Your Zerodha password is **never** seen by this app — you enter it directly on Zerodha's site.
- Only the session cookie (not credentials) is stored in the local SQLite DB.
