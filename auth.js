const puppeteer = require('puppeteer');
const { setState, getState } = require('./db');

let browser = null;
let interceptedEndpoint = null;

/**
 * Launch a visible browser window for the user to log in to Sensibull via Zerodha.
 * After login, we:
 *  1. Capture all auth cookies from sensibull.com
 *  2. Navigate to the target trader's live-positions page
 *  3. Sniff the actual REST API endpoint that serves position data
 *  4. Save cookies + endpoint to DB for future polling
 */
async function launchLoginFlow(traderId, onDone) {
  if (browser) {
    try { await browser.close(); } catch {}
  }

  browser = await puppeteer.launch({
    headless: false,
    defaultViewport: null,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--start-maximized'
    ]
  });

  const page = await browser.newPage();
  interceptedEndpoint = null;
  const capturedApiCalls = new Set();

  // ── Intercept API responses to find the live-positions endpoint ──
  await page.setRequestInterception(true);

  page.on('request', (req) => req.continue());

  page.on('response', async (response) => {
    const url = response.url();
    const status = response.status();

    // Look for the verified PNL / live positions API call
    if (
      status === 200 &&
      (url.includes('verified') || url.includes('live') || url.includes('position')) &&
      (url.includes('api.sensibull.com') || url.includes('oxide.sensibull.com') || url.includes('web.sensibull.com'))
    ) {
      capturedApiCalls.add(url);
      console.log('[AUTH] Intercepted API call:', url);

      try {
        const body = await response.json();
        // Heuristic: if it has "positions" or "live_positions" in the response
        const bodyStr = JSON.stringify(body);
        if (
          bodyStr.includes('position') ||
          bodyStr.includes('pnl') ||
          bodyStr.includes('instrument')
        ) {
          if (!interceptedEndpoint) {
            interceptedEndpoint = url;
            console.log('[AUTH] ✅ Found positions API endpoint:', url);
          }
        }
      } catch {
        // Not JSON or couldn't read body – skip
      }
    }
  });

  // ── Navigate to Sensibull login ──
  console.log('[AUTH] Opening Sensibull login page...');
  await page.goto('https://web.sensibull.com/login', {
    waitUntil: 'networkidle2',
    timeout: 60000
  });

  // Poll until the user is logged in (sensibull sets specific cookies after login)
  console.log('[AUTH] Waiting for user to complete Zerodha login...');

  await waitForLogin(page);

  console.log('[AUTH] Login detected! Navigating to trader live positions...');

  // Navigate to the trader's live-positions page to trigger the API call
  const livePositionsUrl = `https://web.sensibull.com/verified-pnl/${traderId}/live-positions?vbs_src=vbs-following`;
  await page.goto(livePositionsUrl, {
    waitUntil: 'networkidle0',
    timeout: 60000
  });

  // Wait a bit for all API calls to fire
  await delay(5000);

  // ── Capture cookies ──
  const cookies = await browser.pages().then(async (pages) => {
    const allCookies = [];
    for (const p of pages) {
      const c = await p.cookies('https://web.sensibull.com', 'https://api.sensibull.com', 'https://oxide.sensibull.com');
      allCookies.push(...c);
    }
    return allCookies;
  });

  const uniqueCookies = [...new Map(cookies.map(c => [c.name + c.domain, c])).values()];
  console.log(`[AUTH] Captured ${uniqueCookies.length} cookies`);
  console.log('[AUTH] Captured API calls:', [...capturedApiCalls]);

  // Store everything in DB
  const authData = {
    cookies: uniqueCookies,
    endpoint: interceptedEndpoint,
    capturedEndpoints: [...capturedApiCalls],
    traderId,
    capturedAt: new Date().toISOString()
  };

  setState('auth', authData);
  setState('traderId', traderId);

  console.log('[AUTH] Auth data saved.');

  await browser.close();
  browser = null;

  if (onDone) onDone(authData);
  return authData;
}

async function waitForLogin(page) {
  const maxWait = 5 * 60 * 1000; // 5 minutes
  const start = Date.now();

  while (Date.now() - start < maxWait) {
    const cookies = await page.cookies();
    const hasAuthCookie = cookies.some(c =>
      c.name.toLowerCase().includes('session') ||
      c.name.toLowerCase().includes('token') ||
      c.name.toLowerCase().includes('auth') ||
      c.name.toLowerCase().includes('jwt') ||
      c.name.toLowerCase().includes('sb_') ||
      c.name.toLowerCase().includes('user')
    );

    // Also check URL - if user is redirected away from /login, they're logged in
    const currentUrl = page.url();
    const isLoggedIn = hasAuthCookie && !currentUrl.includes('/login');

    if (isLoggedIn) {
      console.log('[AUTH] User logged in! URL:', currentUrl);
      return;
    }

    await delay(2000);
  }

  throw new Error('Login timeout - user did not complete login within 5 minutes');
}

function buildCookieHeader(cookies) {
  return cookies
    .filter(c => c.value && !c.name.startsWith('__utm'))
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
}

async function getSavedAuth() {
  return await getState('auth');
}

function delay(ms) {
  return new Promise(r => setTimeout(r, ms));
}

module.exports = { launchLoginFlow, getSavedAuth, buildCookieHeader };
