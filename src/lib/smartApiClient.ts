import crypto from 'node:crypto';

// Overridable only so the broker simulator test can stand in for Angel One.
const SMARTAPI_BASE = process.env.SMARTAPI_BASE_URL?.trim() || 'https://apiconnect.angelone.in';

export interface SmartApiSessionTokens {
  jwtToken: string;
  refreshToken: string;
  feedToken: string;
  clientId: string;
  loggedInAtIso: string;
}

function base32ToBuffer(base32: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = base32.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) {
      throw new Error('Invalid Base32 character in TOTP secret.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * Generates an RFC-6238 6-digit TOTP code from a Base32 secret using Node's crypto.
 */
export function generateTotpCode(base32Secret: string, nowMs: number = Date.now()): string {
  const key = base32ToBuffer(base32Secret);
  const step = Math.floor(nowMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(step / 0x100000000), 0);
  buf.writeUInt32BE(step >>> 0, 4);

  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  return String(code % 1_000_000).padStart(6, '0');
}

function getEnvCredentials() {
  const apiKey = process.env.ANGEL_API_KEY?.trim() || '';
  const clientId = process.env.ANGEL_CLIENT_ID?.trim() || '';
  const pin = process.env.ANGEL_PIN?.trim() || '';
  const totpSecret = process.env.ANGEL_TOTP_SECRET?.trim() || '';

  if (!apiKey || !clientId || !pin || !totpSecret) {
    throw new Error(
      'Angel One SmartAPI environment variables (ANGEL_API_KEY, ANGEL_CLIENT_ID, ANGEL_PIN, ANGEL_TOTP_SECRET) are not configured.'
    );
  }
  return { apiKey, clientId, pin, totpSecret };
}

function buildSmartApiHeaders(apiKey: string, jwtToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-UserType': 'USER',
    'X-SourceID': 'WEB',
    'X-ClientLocalIP': '127.0.0.1',
    // Angel One ties API orders to the static IP registered for the account (SEBI retail-algo rules).
    'X-ClientPublicIP': process.env.ANGEL_PUBLIC_IP?.trim() || '127.0.0.1',
    'X-MACAddress': '00:00:00:00:00:00',
    'X-PrivateKey': apiKey,
  };
  if (jwtToken) {
    headers.Authorization = `Bearer ${jwtToken}`;
  }
  return headers;
}

// Called with the rejected JWT when SmartAPI says it is invalid or expired;
// returns a fresh one. The server registers this (re-login) at startup.
let refreshExpiredJwt: ((expiredJwt: string) => Promise<string>) | null = null;
export function setJwtRefresher(fn: (expiredJwt: string) => Promise<string>) {
  refreshExpiredJwt = fn;
}

// AG8001 invalid token, AG8002 token expired, AG8003 token missing.
const AUTH_ERROR_CODES = new Set(['AG8001', 'AG8002', 'AG8003']);

async function smartApiFetch<T>(
  endpoint: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; jwtToken?: string },
  retriedAuth = false
): Promise<T> {
  const { apiKey } = getEnvCredentials();
  const res = await fetch(`${SMARTAPI_BASE}${endpoint}`, {
    method: options.method ?? 'POST',
    headers: buildSmartApiHeaders(apiKey, options.jwtToken),
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(12000),
  });

  // A 401 can come back as plain text, so don't assume JSON.
  const text = await res.text();
  let json: { status?: boolean; message?: string; errorcode?: string; data?: T } = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { message: text.slice(0, 200) };
  }

  const authRejected = res.status === 401 || AUTH_ERROR_CODES.has(json.errorcode ?? '');
  // Safe to retry: a request rejected for auth was never executed (no order placed).
  if (authRejected && options.jwtToken && refreshExpiredJwt && !retriedAuth) {
    const freshJwt = await refreshExpiredJwt(options.jwtToken);
    return smartApiFetch<T>(endpoint, { ...options, jwtToken: freshJwt }, true);
  }

  if (!res.ok || !json.status) {
    throw new Error(json.message || `SmartAPI error (${res.status})`);
  }
  return json.data as T;
}

export async function loginSmartApi(): Promise<SmartApiSessionTokens> {
  const { clientId, pin, totpSecret } = getEnvCredentials();
  const totp = generateTotpCode(totpSecret);

  const data = await smartApiFetch<{
    jwtToken: string;
    refreshToken: string;
    feedToken: string;
  }>('/rest/auth/angelbroking/user/v1/loginByPassword', {
    method: 'POST',
    body: {
      clientcode: clientId,
      password: pin,
      totp,
    },
  });

  return {
    jwtToken: data.jwtToken,
    refreshToken: data.refreshToken,
    feedToken: data.feedToken,
    clientId,
    loggedInAtIso: new Date().toISOString(),
  };
}

export async function fetchSmartApiRmsNet(jwtToken: string): Promise<number> {
  const data = await smartApiFetch<{ net?: string | number; availablecash?: string | number }>(
    '/rest/secure/angelbroking/user/v1/getRMS',
    { method: 'GET', jwtToken }
  );
  const net = Number(data?.net ?? data?.availablecash ?? 0);
  if (!Number.isFinite(net) || net <= 0) {
    throw new Error('SmartAPI RMS returned invalid net cash balance.');
  }
  return net;
}

export async function fetchSmartApiLtp(
  jwtToken: string,
  params: { exchange: 'NSE' | 'NFO'; tradingsymbol: string; symboltoken: string }
): Promise<number> {
  const data = await smartApiFetch<{ ltp?: string | number }>(
    '/rest/secure/angelbroking/order/v1/getLtpData',
    {
      method: 'POST',
      jwtToken,
      body: params,
    }
  );
  const ltp = Number(data?.ltp ?? 0);
  if (!Number.isFinite(ltp) || ltp <= 0) {
    throw new Error(`Invalid LTP returned for ${params.tradingsymbol}.`);
  }
  return ltp;
}

export async function fetchSmartApiFiveMinCandles(
  jwtToken: string,
  params: {
    exchange: 'NSE' | 'NFO';
    symboltoken: string;
    fromdate: string; // YYYY-MM-DD HH:mm
    todate: string; // YYYY-MM-DD HH:mm
  }
): Promise<Array<[string, number, number, number, number, number]>> {
  const data = await smartApiFetch<Array<[string, number, number, number, number, number]>>(
    '/rest/secure/angelbroking/historical/v1/getCandleData',
    {
      method: 'POST',
      jwtToken,
      body: {
        exchange: params.exchange,
        symboltoken: params.symboltoken,
        interval: 'FIVE_MINUTE',
        fromdate: params.fromdate,
        todate: params.todate,
      },
    }
  );
  return Array.isArray(data) ? data : [];
}

export async function placeSmartApiOrder(
  jwtToken: string,
  params: {
    exchange: 'NSE' | 'NFO';
    tradingsymbol: string;
    symboltoken: string;
    transactiontype: 'BUY' | 'SELL';
    ordertype: 'LIMIT' | 'MARKET' | 'STOPLOSS_MARKET';
    quantity: number;
    price?: number;
    triggerprice?: number;
    ordertag?: string;
  }
): Promise<string> {
  let data: { orderid?: string };
  try {
    data = await smartApiFetch<{ orderid?: string }>(
      '/rest/secure/angelbroking/order/v1/placeOrder',
      {
        method: 'POST',
        jwtToken,
        body: {
          variety: params.ordertype.startsWith('STOPLOSS') ? 'STOPLOSS' : 'NORMAL',
          tradingsymbol: params.tradingsymbol,
          symboltoken: params.symboltoken,
          exchange: params.exchange,
          transactiontype: params.transactiontype,
          ordertype: params.ordertype,
          producttype: 'INTRADAY',
          duration: 'DAY',
          price: String(params.price ?? 0),
          triggerprice: String(params.triggerprice ?? 0),
          quantity: String(params.quantity),
          ...(params.ordertag ? { ordertag: params.ordertag } : {}),
        },
      }
    );
  } catch (err) {
    // A timeout or dropped connection does not mean the order was not placed.
    // Look it up by its tag before reporting failure, so the caller never
    // re-sends it (duplicate) or forgets a live order (orphan).
    if (!params.ordertag) throw err;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const found = findLiveOrderByTag(await fetchSmartApiOrderBook(jwtToken).catch(() => []), params.ordertag);
    if (!found) throw err;
    return found.orderid;
  }

  if (!data?.orderid) {
    throw new Error('SmartAPI did not return an orderid.');
  }
  return data.orderid;
}

export interface SmartApiOrderBookRow {
  orderid: string;
  orderstatus: string;
  averageprice?: string | number;
  filledshares?: string | number;
  tradingsymbol?: string;
  variety?: string;
  ordertag?: string;
}

/** The order carrying this tag unless the exchange rejected or cancelled it. */
export function findLiveOrderByTag(
  rows: SmartApiOrderBookRow[],
  tag: string
): SmartApiOrderBookRow | null {
  const row = rows.find((o) => o.ordertag === tag);
  if (!row) return null;
  return ['rejected', 'cancelled'].includes(String(row.orderstatus || '').toLowerCase()) ? null : row;
}

export interface SmartApiNetPosition {
  tradingsymbol: string;
  symboltoken: string;
  producttype: string;
  netqty: number; // signed: negative = short
}

export async function fetchSmartApiNetPositions(jwtToken: string): Promise<SmartApiNetPosition[]> {
  const data = await smartApiFetch<Array<Record<string, unknown>> | null>(
    '/rest/secure/angelbroking/order/v1/getPosition',
    { method: 'GET', jwtToken }
  );
  return (Array.isArray(data) ? data : []).map((p) => {
    // Reconciliation acts on these two fields; a silent 0 here could cancel a live stop.
    const netqty = Number(p.netqty);
    if (p.symboltoken === undefined || !Number.isFinite(netqty)) {
      throw new Error(`Unexpected getPosition row shape: ${JSON.stringify(p).slice(0, 200)}`);
    }
    return {
      tradingsymbol: String(p.tradingsymbol ?? ''),
      symboltoken: String(p.symboltoken),
      producttype: String(p.producttype ?? ''),
      netqty,
    };
  });
}

export async function fetchSmartApiOrderBook(
  jwtToken: string
): Promise<SmartApiOrderBookRow[]> {
  const data = await smartApiFetch<SmartApiOrderBookRow[] | null>(
    '/rest/secure/angelbroking/order/v1/getOrderBook',
    { method: 'GET', jwtToken }
  );
  return Array.isArray(data) ? data : [];
}

export async function getSmartApiOrder(
  jwtToken: string,
  orderId: string
): Promise<SmartApiOrderBookRow | null> {
  const rows = await fetchSmartApiOrderBook(jwtToken);
  return rows.find((o) => o.orderid === orderId) ?? null;
}

export async function getSmartApiFillPrice(
  jwtToken: string,
  orderId: string,
  fallbackLtp?: () => Promise<number>
): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const rows = await fetchSmartApiOrderBook(jwtToken);
    const match = rows.find(
      (o) =>
        o.orderid === orderId &&
        String(o.orderstatus || '').toLowerCase() === 'complete'
    );
    if (match) {
      const avg = Number(match.averageprice ?? 0);
      if (Number.isFinite(avg) && avg > 0) {
        return avg;
      }
    }
    if (attempt < 4) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  if (fallbackLtp) {
    return fallbackLtp();
  }
  throw new Error(`Timed out waiting for average fill price on order ${orderId}.`);
}

export async function cancelSmartApiOrder(
  jwtToken: string,
  orderId: string,
  variety: 'NORMAL' | 'STOPLOSS'
): Promise<void> {
  if (!orderId) return;
  await smartApiFetch<unknown>('/rest/secure/angelbroking/order/v1/cancelOrder', {
    method: 'POST',
    jwtToken,
    body: {
      variety,
      orderid: orderId,
    },
  });
}

