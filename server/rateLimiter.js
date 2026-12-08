import { isIP } from 'node:net';

// ============================================================
// IN-MEMORY USER RATE LIMITER UNTUK ENDPOINT KTP
// Membatasi request per user ID untuk mencegah spam & pembengkakan biaya API
// ============================================================

const requestHistory = new Map(); // Map<userId, number[]> (timestamps)

// Bersihkan data lama setiap 5 menit agar tidak boros RAM
setInterval(() => {
  const now = Date.now();
  const windowMs = 60 * 1000;
  for (const [userId, timestamps] of requestHistory.entries()) {
    const valid = timestamps.filter((t) => now - t < windowMs);
    if (valid.length === 0) {
      requestHistory.delete(userId);
    } else {
      requestHistory.set(userId, valid);
    }
  }
}, 5 * 60 * 1000);

export function ktpRateLimiter(req, res, next) {
  const maxRequests = parseInt(process.env.KTP_RATE_LIMIT_PER_MINUTE, 10) || 10;
  const windowMs = 60 * 1000; // 1 menit

  // Dapatkan identitas user dari session atau fallback ke IP
  const userId = req.sessionUser?.id || req.sessionUser?.userId || req.ip || 'anonymous';
  const now = Date.now();

  const userTimestamps = requestHistory.get(userId) || [];
  // Hanya simpan timestamp dalam jendela 1 menit terakhir
  const recentTimestamps = userTimestamps.filter((t) => now - t < windowMs);

  if (recentTimestamps.length >= maxRequests) {
    const oldestInWindow = recentTimestamps[0];
    const waitSeconds = Math.ceil((windowMs - (now - oldestInWindow)) / 1000);
    return res.status(429).json({
      success: false,
      message: `Terlalu banyak permintaan scan KTP. Mohon tunggu ${waitSeconds} detik sebelum mencoba lagi.`,
      code: 'RATE_LIMIT_EXCEEDED',
      retryAfterSeconds: waitSeconds,
    });
  }

  recentTimestamps.push(now);
  requestHistory.set(userId, recentTimestamps);
  next();
}



// ============================================================
// LOGIN RATE LIMITER
// 5 kegagalan per kombinasi IP/email dan 30 per IP,
// menggunakan jendela berjalan selama 15 menit.
// ============================================================

const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_ACCOUNT_MAX = 5;
const LOGIN_IP_MAX = 30;
const MAX_LOGIN_BUCKETS = 20000;

function getLoginClientIp(req) {
  const peerAddress = (
    req.socket?.remoteAddress ||
    req.connection?.remoteAddress ||
    ''
  ).toLowerCase();

  // Hanya koneksi loopback yang boleh memasok IP pengunjung Cloudflare.
  const trustedLocalProxy = [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
  ].includes(peerAddress);

  const cloudflareIp = req.headers?.['cf-connecting-ip'];

  if (
    trustedLocalProxy &&
    typeof cloudflareIp === 'string' &&
    isIP(cloudflareIp.trim())
  ) {
    return cloudflareIp.trim();
  }

  return peerAddress || req.ip || 'unknown';
}

function getRecentLoginAttempts(key, now = Date.now()) {
  if (!key) return [];

  const existing = loginAttempts.get(key) || [];
  const recent = existing.filter((timestamp) => now - timestamp < LOGIN_WINDOW_MS);

  if (recent.length) {
    loginAttempts.set(key, recent);
  } else {
    loginAttempts.delete(key);
  }

  return recent;
}

function saveLoginAttempt(key, now) {
  if (!key) return;

  let recent = getRecentLoginAttempts(key, now);

  // Batasi penggunaan memori jika terjadi banyak alamat IP unik.
  if (!loginAttempts.has(key) && loginAttempts.size >= MAX_LOGIN_BUCKETS) {
    for (const [candidate, timestamps] of loginAttempts.entries()) {
      if (!timestamps.length || now - timestamps[timestamps.length - 1] >= LOGIN_WINDOW_MS) {
        loginAttempts.delete(candidate);
      }
      if (loginAttempts.size < MAX_LOGIN_BUCKETS) break;
    }
  }

  if (!loginAttempts.has(key) && loginAttempts.size >= MAX_LOGIN_BUCKETS) {
    return;
  }

  recent.push(now);
  loginAttempts.set(key, recent);
}

export function loginRateLimiter(req, res, next) {
  const now = Date.now();
  const ip = getLoginClientIp(req);

  const email = typeof req.body?.email === 'string'
    ? req.body.email.trim().toLowerCase()
    : '';

  const ipKey = `login:ip:${ip}`;
  const accountKey = email && email.length <= 254
    ? `login:account:${ip}:${email}`
    : null;

  const ipAttempts = getRecentLoginAttempts(ipKey, now);
  const accountAttempts = getRecentLoginAttempts(accountKey, now);

  const blockedBuckets = [];

  if (ipAttempts.length >= LOGIN_IP_MAX) {
    blockedBuckets.push(ipAttempts);
  }

  if (accountAttempts.length >= LOGIN_ACCOUNT_MAX) {
    blockedBuckets.push(accountAttempts);
  }

  if (blockedBuckets.length) {
    const retryMs = Math.max(
      ...blockedBuckets.map((entries) => entries[0] + LOGIN_WINDOW_MS - now)
    );

    const retrySeconds = Math.max(1, Math.ceil(retryMs / 1000));

    res.setHeader('Retry-After', String(retrySeconds));

    return res.status(429).json({
      success: false,
      message: `Terlalu banyak percobaan login. Coba lagi dalam ${retrySeconds} detik.`,
      code: 'LOGIN_RATE_LIMITED',
      retryAfterSeconds: retrySeconds,
    });
  }

  req.loginRateLimitKeys = { ipKey, accountKey };
  next();
}

export function recordLoginFailure(req) {
  const keys = req.loginRateLimitKeys;
  if (!keys) return;

  const now = Date.now();
  saveLoginAttempt(keys.ipKey, now);

  if (keys.accountKey) {
    saveLoginAttempt(keys.accountKey, now);
  }
}

export function clearLoginAccountFailures(req) {
  const accountKey = req.loginRateLimitKeys?.accountKey;
  if (accountKey) loginAttempts.delete(accountKey);
}

// Bersihkan bucket login kedaluwarsa secara berkala.
setInterval(() => {
  const now = Date.now();

  for (const key of loginAttempts.keys()) {
    getRecentLoginAttempts(key, now);
  }
}, 5 * 60 * 1000).unref?.();
