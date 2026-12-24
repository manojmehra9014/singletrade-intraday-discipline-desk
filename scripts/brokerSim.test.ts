// End-to-end: runs the real server.ts against a fake Angel One SmartAPI and
// checks the paths that lose money when wrong. `npm run test:e2e`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getTodayIstDateString } from '../src/lib/tradingRules.ts';

interface FakeOrder {
  orderid: string;
  orderstatus: string;
  ordertype: string;
  transactiontype: string;
  quantity: number;
  averageprice: number;
  filledshares: number;
  ordertag?: string;
  symboltoken: string;
}

/** Just enough SmartAPI to drive the desk. `dropNextMarketResponse` simulates a timeout after the order landed. */
function fakeBroker() {
  const state = {
    ltp: 812.5,
    orders: [] as FakeOrder[],
    positions: [] as Array<{ tradingsymbol: string; symboltoken: string; producttype: string; netqty: number }>,
    dropNextMarketResponse: false,
    rmsNet: '200000',
  };
  const ok = (res: http.ServerResponse, data: unknown) => res.end(JSON.stringify({ status: true, data }));
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = body ? JSON.parse(body) : {};
      const url = req.url ?? '';
      if (url.endsWith('/loginByPassword')) return ok(res, { jwtToken: 'jwt', refreshToken: 'r', feedToken: 'f' });
      if (url.endsWith('/getRMS')) return ok(res, { net: state.rmsNet });
      if (url.endsWith('/getLtpData')) return ok(res, { ltp: state.ltp });
      if (url.endsWith('/getCandleData')) return ok(res, []);
      if (url.endsWith('/getOrderBook')) return ok(res, state.orders);
      if (url.endsWith('/getPosition')) return ok(res, state.positions);
      if (url.endsWith('/cancelOrder')) {
        const o = state.orders.find((x) => x.orderid === b.orderid);
        if (!o || !['trigger pending', 'open'].includes(o.orderstatus)) {
          return res.end(JSON.stringify({ status: false, message: 'Order not cancellable' }));
        }
        o.orderstatus = 'cancelled';
        return ok(res, { orderid: o.orderid });
      }
      if (url.endsWith('/placeOrder')) {
        const qty = Number(b.quantity);
        const isStop = b.ordertype === 'STOPLOSS_MARKET';
        const o: FakeOrder = {
          orderid: String(1000 + state.orders.length),
          orderstatus: isStop ? 'trigger pending' : 'complete',
          ordertype: b.ordertype,
          transactiontype: b.transactiontype,
          quantity: qty,
          averageprice: isStop ? 0 : state.ltp,
          filledshares: isStop ? 0 : qty,
          ordertag: b.ordertag,
          symboltoken: b.symboltoken,
        };
        state.orders.push(o);
        if (!isStop) {
          const signed = b.transactiontype === 'BUY' ? qty : -qty;
          const p = state.positions.find((x) => x.symboltoken === b.symboltoken);
          if (p) p.netqty += signed;
          else state.positions.push({ tradingsymbol: b.tradingsymbol, symboltoken: b.symboltoken, producttype: 'INTRADAY', netqty: signed });
        }
        if (b.ordertype === 'MARKET' && state.dropNextMarketResponse) {
          state.dropNextMarketResponse = false;
          res.statusCode = 504;
          return res.end('upstream timeout');
        }
        return ok(res, { orderid: o.orderid });
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ status: false, message: `fake broker: no ${url}` }));
    });
  });
  return { state, server };
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function openPosition(mode: 'LIVE' | 'PAPER', slOrderId: string) {
  return {
    id: 'pos-test', symbol: 'SBIN-EQ', token: '3045', exchange: 'NSE', direction: 'BUY', mode,
    entryPrice: 800, marketableLimitPrice: 801.6, initialQty: 40, remainingQty: 40,
    initialSl: 780, currentSl: 780, target5Price: 1050, target10Price: 1300,
    halfBooked: false, bookedPnlRupees: 0, chargesEstimate: 60, capitalAtEntry: 200_000,
    entryOrderId: 'E1', slOrderId, slOrderStatus: 'ACTIVE_EXCHANGE', openedAtIst: '10:05',
    reason: 'test', lastLtp: 805, events: [],
  };
}

function seedState(dataDir: string, session: Record<string, unknown>) {
  fs.mkdirSync(dataDir, { recursive: true });
  const base = {
    date: getTodayIstDateString(), mode: 'PAPER', runnerSlPolicy: 'BREAKEVEN_ONLY', capital: 200_000,
    misLeverageEquity: 5, watchlistSymbols: ['SBIN-EQ'], selectedSymbol: 'SBIN-EQ', botStatus: 'IN_POSITION',
    botStatusMessage: '', autoRunning: false, lastScanIst: null, scripMasterUpdatedDate: null,
    resolvedTokenCount: 1, activePosition: null, lastClosedTradeId: null,
  };
  fs.writeFileSync(path.join(dataDir, 'agent_state.json'), JSON.stringify({ session: { ...base, ...session }, watchlist: [] }));
}

async function startDesk(dataDir: string, brokerUrl: string, extraEnv: Record<string, string> = {}): Promise<{ url: string; child: ChildProcess; logs: string[] }> {
  const port = await freePort();
  const logs: string[] = [];
  const child = spawn(path.resolve('node_modules/.bin/tsx'), ['server.ts'], {
    env: {
      ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir,
      SMARTAPI_BASE_URL: brokerUrl, ANGEL_API_KEY: 'k', ANGEL_CLIENT_ID: 'c', ANGEL_PIN: '1',
      ANGEL_TOTP_SECRET: 'JBSWY3DPEHPK3PXP', AUTO_START: 'false', DESK_PASSWORD: '', ALERT_WEBHOOK_URL: '',
      ANGEL_ORDER_TYPES_CONFIRMED: '', ANGEL_PUBLIC_IP: '', PAPER_CAPITAL: '', ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d) => logs.push(String(d)));
  child.stderr!.on('data', (d) => logs.push(String(d)));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${url}/api/health`)).ok) return { url, child, logs };
    } catch { /* not up yet */ }
    await sleep(100);
  }
  child.kill();
  throw new Error(`desk did not start:\n${logs.join('')}`);
}

async function waitFor<T>(fn: () => T | undefined | null | false, ms: number, what: string, logs: string[]): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}\n${logs.join('')}`);
}

const journalRows = (dataDir: string) => {
  const f = path.join(dataDir, 'trade_journal.csv');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf-8').trim().split('\n').slice(1) : [];
};
const session = (dataDir: string) =>
  JSON.parse(fs.readFileSync(path.join(dataDir, 'agent_state.json'), 'utf-8')).session;

async function withDesk(
  seed: (broker: ReturnType<typeof fakeBroker>['state'], dataDir: string) => void,
  run: (ctx: { url: string; dataDir: string; broker: ReturnType<typeof fakeBroker>['state']; logs: string[] }) => Promise<void>,
  extraEnv: Record<string, string> = {}
) {
  const { state, server } = fakeBroker();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const brokerUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'singletrade-e2e-'));
  seed(state, dataDir);
  const desk = await startDesk(dataDir, brokerUrl, extraEnv);
  try {
    await run({ url: desk.url, dataDir, broker: state, logs: desk.logs });
  } finally {
    desk.child.kill();
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

const pendingSl = (orderid: string): FakeOrder => ({
  orderid, orderstatus: 'trigger pending', ordertype: 'STOPLOSS_MARKET', transactiontype: 'SELL',
  quantity: 40, averageprice: 0, filledshares: 0, symboltoken: '3045',
});

test('LIVE position closed outside the desk: SL cancelled (no reverse position), trade journaled', async () => {
  await withDesk(
    (broker, dataDir) => {
      broker.orders.push(pendingSl('900'));
      // User exited in the broker app: the day's book still lists SBIN, now at 0.
      broker.positions = [{ tradingsymbol: 'SBIN-EQ', symboltoken: '3045', producttype: 'INTRADAY', netqty: 0 }];
      seedState(dataDir, { mode: 'LIVE', activePosition: openPosition('LIVE', '900') });
    },
    async ({ dataDir, broker, logs }) => {
      await waitFor(() => journalRows(dataDir).length === 1, 15_000, 'journal row', logs);
      assert.equal(broker.orders.find((o) => o.orderid === '900')?.orderstatus, 'cancelled');
      assert.equal(broker.orders.length, 1, 'no new orders placed');
      assert.match(journalRows(dataDir)[0], /,live,SBIN-EQ,BUY,.*,manual,/);
      assert.equal(session(dataDir).activePosition, null);
    }
  );
});

test('crash mid half-book (broker holds 20, desk expects 40, no SL): stop re-placed for the 20 actually held', async () => {
  await withDesk(
    (broker, dataDir) => {
      broker.orders.push({ ...pendingSl('902'), orderstatus: 'cancelled' });
      broker.positions = [{ tradingsymbol: 'SBIN-EQ', symboltoken: '3045', producttype: 'INTRADAY', netqty: 20 }];
      seedState(dataDir, { mode: 'LIVE', activePosition: openPosition('LIVE', '') });
    },
    async ({ broker, logs }) => {
      // After 15:10 IST the desk also squares off right away; either way every
      // order must be for the 20 really held, and no reverse position may appear.
      const sl = await waitFor(
        () => broker.orders.find((o) => o.ordertype === 'STOPLOSS_MARKET' && o.orderid !== '902'),
        15_000,
        'new stop order',
        logs
      );
      assert.equal(sl.quantity, 20);
      assert.equal(sl.transactiontype, 'SELL');
      await sleep(1_000);
      for (const o of broker.orders.filter((x) => x.orderid !== '902')) assert.equal(o.quantity, 20, JSON.stringify(o));
      assert.ok(broker.positions[0].netqty >= 0, 'no reverse position');
    }
  );
});

test('kill switch flattens a LIVE position exactly once even when the exit response is lost, then blocks arming', async () => {
  await withDesk(
    (broker, dataDir) => {
      broker.orders.push(pendingSl('901'));
      broker.positions = [{ tradingsymbol: 'SBIN-EQ', symboltoken: '3045', producttype: 'INTRADAY', netqty: 40 }];
      broker.dropNextMarketResponse = true;
      seedState(dataDir, { mode: 'LIVE', activePosition: openPosition('LIVE', '901') });
    },
    async ({ url, dataDir, broker }) => {
      const res = await fetch(`${url}/api/kill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engage: true, reason: 'e2e drill' }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      const exits = broker.orders.filter((o) => o.ordertype === 'MARKET');
      assert.equal(exits.length, 1, 'exactly one exit order despite the dropped response');
      assert.match(exits[0].ordertag ?? '', /^ST\d{6}X/);
      assert.equal(broker.positions[0].netqty, 0);
      assert.equal(broker.orders.find((o) => o.orderid === '901')?.orderstatus, 'cancelled');
      assert.equal(journalRows(dataDir).length, 1);
      assert.equal(session(dataDir).killSwitchReason, 'e2e drill');

      const arm = await fetch(`${url}/api/bot/start`, { method: 'POST' });
      assert.equal(arm.status, 403);
      assert.match((await arm.json()).error, /Kill switch engaged/);
    }
  );
});

test('PAPER position left over from yesterday is closed at last LTP, dated yesterday', async () => {
  const yesterday = new Date(Date.parse(`${getTodayIstDateString()}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  await withDesk(
    (_broker, dataDir) => seedState(dataDir, { date: yesterday, activePosition: openPosition('PAPER', 'PAPER-SLM') }),
    async ({ dataDir, logs }) => {
      await waitFor(() => journalRows(dataDir).length === 1, 15_000, 'journal row', logs);
      const row = journalRows(dataDir)[0];
      assert.ok(row.startsWith(`${yesterday},paper,SBIN-EQ,BUY,800.00,805.00,`), row);
      assert.match(row, /,time,/);
    }
  );
});

test('arming in LIVE is refused while any live gate fails', async () => {
  await withDesk(
    (_broker, dataDir) => seedState(dataDir, { mode: 'LIVE', botStatus: 'IDLE' }),
    async ({ url }) => {
      const arm = await fetch(`${url}/api/bot/start`, { method: 'POST' });
      assert.equal(arm.status, 403);
      assert.match((await arm.json()).error, /LIVE gate failed/);
      const state = await (await fetch(`${url}/api/state`)).json();
      assert.equal(state.liveGates.allPassed, false);
      assert.equal(state.session.autoRunning, false);
    }
  );
});

const pendingEntry = (orderId: string | null) => ({
  date: getTodayIstDateString(), tag: `ST${getTodayIstDateString().replace(/-/g, '').slice(2)}E`, orderId,
  symbol: 'SBIN-EQ', token: '3045', side: 'BUY', qty: 40, sl: 780, limitPrice: 801.6, capital: 200_000, reason: 'test',
});
const entryOrder = (status: string, filled: number): FakeOrder => ({
  orderid: '950', orderstatus: status, ordertype: 'LIMIT', transactiontype: 'BUY', quantity: 40,
  averageprice: filled ? 800 : 0, filledshares: filled, ordertag: pendingEntry(null).tag, symboltoken: '3045',
});

test('entry filled but the desk lost track of it (error/crash mid-entry): position adopted, stop placed for the fill', async () => {
  await withDesk(
    (broker, dataDir) => {
      // Placement response was lost (orderId null); the broker filled it anyway.
      broker.orders.push(entryOrder('complete', 40));
      broker.positions = [{ tradingsymbol: 'SBIN-EQ', symboltoken: '3045', producttype: 'INTRADAY', netqty: 40 }];
      seedState(dataDir, { mode: 'LIVE', botStatus: 'ERROR', pendingEntry: pendingEntry(null) });
    },
    async ({ dataDir, broker, logs }) => {
      const sl = await waitFor(
        () => broker.orders.find((o) => o.ordertype === 'STOPLOSS_MARKET'),
        15_000,
        'stop for the orphaned fill',
        logs
      );
      assert.equal(sl.quantity, 40);
      assert.equal(sl.transactiontype, 'SELL');
      assert.equal(broker.orders.filter((o) => o.ordertype === 'LIMIT').length, 1, 'no second entry');
      const s = await waitFor(() => (session(dataDir).pendingEntry === null ? session(dataDir) : null), 5_000, 'pending cleared', logs);
      // Before 15:10 IST it is now managed; after, the desk may already have squared it off.
      if (s.activePosition) assert.equal(s.activePosition.entryPrice, 800);
      else assert.equal(journalRows(dataDir).length, 1);
    }
  );
});

test('unfilled entry left resting after an error is cancelled and the day ends flat', async () => {
  await withDesk(
    (broker, dataDir) => {
      broker.orders.push(entryOrder('open', 0));
      seedState(dataDir, { mode: 'LIVE', botStatus: 'ERROR', pendingEntry: pendingEntry('950') });
    },
    async ({ dataDir, broker, logs }) => {
      await waitFor(() => session(dataDir).pendingEntry === null, 15_000, 'pending cleared', logs);
      assert.equal(broker.orders[0].orderstatus, 'cancelled');
      assert.equal(broker.orders.length, 1, 'no stop or exit for a position that never existed');
      assert.equal(session(dataDir).activePosition, null);
      assert.equal(session(dataDir).botStatus, 'DONE_TODAY');
    }
  );
});

test('PAPER arms on PAPER_CAPITAL with ₹0 in the Angel One account; LIVE still uses the real balance', async () => {
  await withDesk(
    (broker, dataDir) => {
      broker.rmsNet = '0';
      seedState(dataDir, { botStatus: 'IDLE', capital: null });
    },
    async ({ url, broker }) => {
      const arm = await fetch(`${url}/api/bot/start`, { method: 'POST' });
      assert.equal(arm.status, 200, await arm.clone().text());
      assert.equal((await arm.json()).session.capital, 150_000);

      const live = await fetch(`${url}/api/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestedMode: 'LIVE', confirmationText: 'GO LIVE' }),
      });
      assert.equal(live.status, 502, 'LIVE reads the real (empty) balance');
      assert.equal(broker.orders.length, 0);
    },
    { PAPER_CAPITAL: '150000' }
  );
});
