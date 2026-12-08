import crypto from 'node:crypto';
import { isIP } from 'node:net';
import db, { hashPassword, verifyPassword, SESSION_TTL_MS } from './db.js';
import { sendOtpEmail } from './mailer.js';

const OTP_LIFETIME = 10 * 60 * 1000;
const CHALLENGE_LIFETIME = 5 * 60 * 1000;
const RATE_WINDOW = 15 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const CHALLENGE_MAX_ATTEMPTS = 5;

const GENERIC_REQUEST_MESSAGE =
  'Jika email terdaftar dan aktif, kode verifikasi akan dikirim ke alamat tersebut.';

function normalizeEmail(value) {
  return typeof value === 'string'
    ? value.trim().toLowerCase()
    : '';
}

function getClientIp(req) {
  const peer = String(req.socket?.remoteAddress || req.ip || 'unknown')
    .toLowerCase();

  const trustedLocalProxy = [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
  ].includes(peer);

  const forwarded = req.headers?.['cf-connecting-ip'];

  if (
    trustedLocalProxy &&
    typeof forwarded === 'string' &&
    isIP(forwarded.trim())
  ) {
    return forwarded.trim();
  }

  return peer;
}

function getOtpPepper() {
  const value = process.env.OTP_PEPPER || '';

  if (!/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error('OTP_PEPPER belum dikonfigurasi dengan benar.');
  }

  return Buffer.from(value, 'hex');
}

function hashOtp(email, code) {
  return crypto
    .createHmac('sha256', getOtpPepper())
    .update(`${email}:${code}`)
    .digest('hex');
}

function hashChallenge(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function safeEqualHex(left, right) {
  if (
    typeof left !== 'string' ||
    typeof right !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(left) ||
    !/^[a-f0-9]{64}$/i.test(right)
  ) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(left, 'hex'),
    Buffer.from(right, 'hex')
  );
}

function getActiveUser(email) {
  return db.prepare(`
    SELECT
      u.id,
      u.email,
      u.password,
      u.role,
      u.name,
      u.department
    FROM users u
    INNER JOIN employees e
      ON lower(trim(e.email)) = lower(trim(u.email))
    WHERE lower(trim(u.email)) = ?
      AND lower(trim(COALESCE(e.status, ''))) = 'active'
    LIMIT 1
  `).get(email);
}

function checkAndRecordOtpRate(email, ip, now) {
  const since = now - RATE_WINDOW;

  const transaction = db.transaction(() => {
    db.prepare('DELETE FROM otp_send_logs WHERE createdAt < ?')
      .run(now - 24 * 60 * 60 * 1000);

    db.prepare('DELETE FROM email_otps WHERE expiresAt <= ?')
      .run(now);

    db.prepare('DELETE FROM auth_challenges WHERE expiresAt <= ?')
      .run(now);

    const emailCount = db.prepare(`
      SELECT COUNT(*) AS total
      FROM otp_send_logs
      WHERE email = ? AND createdAt > ?
    `).get(email, since).total;

    const ipCount = db.prepare(`
      SELECT COUNT(*) AS total
      FROM otp_send_logs
      WHERE clientIp = ? AND createdAt > ?
    `).get(ip, since).total;

    const lastRequest = db.prepare(`
      SELECT createdAt
      FROM otp_send_logs
      WHERE email = ?
      ORDER BY createdAt DESC
      LIMIT 1
    `).get(email);

    const resendTooSoon =
      lastRequest && now - lastRequest.createdAt < 60 * 1000;

    if (emailCount >= 3 || ipCount >= 20 || resendTooSoon) {
      return false;
    }

    db.prepare(`
      INSERT INTO otp_send_logs (email, clientIp, createdAt)
      VALUES (?, ?, ?)
    `).run(email, ip, now);

    return true;
  });

  return transaction();
}

export async function requestEmailOtp(req, res) {
  const email = normalizeEmail(req.body?.email);

  if (!email || email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({
      success: false,
      message: 'Format email tidak valid.',
    });
  }

  try {
    const now = Date.now();
    const ip = getClientIp(req);

    if (!checkAndRecordOtpRate(email, ip, now)) {
      return res.status(429).json({
        success: false,
        message: 'Terlalu banyak permintaan OTP. Silakan coba lagi nanti.',
      });
    }

    const user = getActiveUser(email);

    // Jangan mengungkap apakah email terdaftar atau tidak.
    if (!user) {
      return res.json({
        success: true,
        message: GENERIC_REQUEST_MESSAGE,
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashOtp(email, code);

    db.prepare(`
      INSERT INTO email_otps (email, codeHash, expiresAt, attempts, createdAt)
      VALUES (?, ?, ?, 0, ?)
      ON CONFLICT(email) DO UPDATE SET
        codeHash = excluded.codeHash,
        expiresAt = excluded.expiresAt,
        attempts = 0,
        createdAt = excluded.createdAt
    `).run(email, codeHash, now + OTP_LIFETIME, now);

    try {
      await sendOtpEmail(email, code);
    } catch (mailError) {
      db.prepare(`
        DELETE FROM email_otps
        WHERE email = ? AND codeHash = ?
      `).run(email, codeHash);

      console.error('[OTP MAIL] Pengiriman email gagal:', mailError.message);
    }

    return res.json({
      success: true,
      message: GENERIC_REQUEST_MESSAGE,
    });
  } catch (error) {
    console.error('[OTP REQUEST]', error.message);

    // Pesan tetap generik agar tidak membocorkan keberadaan akun.
    return res.json({
      success: true,
      message: GENERIC_REQUEST_MESSAGE,
    });
  }
}

export function verifyEmailOtp(req, res) {
  const email = normalizeEmail(req.body?.email);
  const code = typeof req.body?.code === 'string'
    ? req.body.code.trim()
    : '';

  if (
    !email ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !/^\d{6}$/.test(code)
  ) {
    return res.status(400).json({
      success: false,
      message: 'Email atau kode OTP tidak valid.',
    });
  }

  try {
    const now = Date.now();
    const codeHash = hashOtp(email, code);
    const challenge = crypto.randomBytes(32).toString('hex');
    const challengeHash = hashChallenge(challenge);

    const user = getActiveUser(email);
    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Kode OTP tidak valid atau sudah kedaluwarsa.',
      });
    }

    const issueChallenge = db.transaction(() => {
      const otp = db.prepare(`
        SELECT *
        FROM email_otps
        WHERE email = ?
      `).get(email);

      if (!otp || otp.expiresAt <= now ||
          otp.attempts >= OTP_MAX_ATTEMPTS) {
        db.prepare('DELETE FROM email_otps WHERE email = ?').run(email);
        return false;
      }

      if (!safeEqualHex(otp.codeHash, codeHash)) {
        const attempts = otp.attempts + 1;

        if (attempts >= OTP_MAX_ATTEMPTS) {
          db.prepare('DELETE FROM email_otps WHERE email = ?').run(email);
        } else {
          db.prepare(`
            UPDATE email_otps SET attempts = ? WHERE email = ?
          `).run(attempts, email);
        }

        return false;
      }

      db.prepare('DELETE FROM email_otps WHERE email = ?').run(email);

      db.prepare(`
        INSERT INTO auth_challenges
          (tokenHash, email, expiresAt, attempts, createdAt)
        VALUES (?, ?, ?, 0, ?)
      `).run(
        challengeHash,
        email,
        now + CHALLENGE_LIFETIME,
        now
      );

      return true;
    });

    if (!issueChallenge()) {
      return res.status(401).json({
        success: false,
        message: 'Kode OTP tidak valid atau sudah kedaluwarsa.',
      });
    }

    return res.json({
      success: true,
      challenge,
      passwordSetupRequired: !user.password,
      message: 'Email berhasil diverifikasi.',
    });
  } catch (error) {
    console.error('[OTP VERIFY]', error);
    return res.status(500).json({
      success: false,
      message: 'Verifikasi email gagal diproses.',
    });
  }
}

export function completeOtpLogin(req, res) {
  const challenge = typeof req.body?.challenge === 'string'
    ? req.body.challenge.trim()
    : '';

  const password = typeof req.body?.password === 'string'
    ? req.body.password
    : '';

  if (!/^[a-f0-9]{64}$/i.test(challenge) ||
      password.length === 0 ||
      password.length > 1024) {
    return res.status(400).json({
      success: false,
      message: 'Data autentikasi tidak valid.',
    });
  }

  try {
    const now = Date.now();
    const tokenHash = hashChallenge(challenge);

    const pending = db.prepare(`
      SELECT *
      FROM auth_challenges
      WHERE tokenHash = ? AND expiresAt > ?
    `).get(tokenHash, now);

    if (!pending || pending.attempts >= CHALLENGE_MAX_ATTEMPTS) {
      return res.status(401).json({
        success: false,
        message: 'Verifikasi email kedaluwarsa. Silakan minta OTP baru.',
      });
    }

    const user = getActiveUser(pending.email);

    if (!user) {
      db.prepare('DELETE FROM auth_challenges WHERE tokenHash = ?')
        .run(tokenHash);

      return res.status(401).json({
        success: false,
        message: 'Akun tidak aktif atau tidak diizinkan.',
      });
    }

    const needsSetup = !user.password;

    if (needsSetup) {
      if (password.length < 8) {
        return res.status(400).json({
          success: false,
          message: 'Password pertama harus minimal 8 karakter.',
        });
      }
    } else if (!verifyPassword(password, user.password)) {
      const attempts = pending.attempts + 1;

      if (attempts >= CHALLENGE_MAX_ATTEMPTS) {
        db.prepare('DELETE FROM auth_challenges WHERE tokenHash = ?')
          .run(tokenHash);
      } else {
        db.prepare(`
          UPDATE auth_challenges SET attempts = ? WHERE tokenHash = ?
        `).run(attempts, tokenHash);
      }

      return res.status(401).json({
        success: false,
        message: 'Kata sandi salah.',
      });
    }

    const newPasswordHash = needsSetup
      ? hashPassword(password)
      : user.password;

    const sessionToken = crypto.randomBytes(32).toString('hex');
    const createdAt = new Date().toISOString();
    const expiresAt = Date.now() + SESSION_TTL_MS;

    const finishLogin = db.transaction(() => {
      const currentChallenge = db.prepare(`
        SELECT *
        FROM auth_challenges
        WHERE tokenHash = ? AND expiresAt > ?
      `).get(tokenHash, Date.now());

      if (!currentChallenge) return false;

      const currentUser = getActiveUser(pending.email);

      if (!currentUser ||
          currentUser.id !== user.id ||
          currentUser.role !== user.role) {
        db.prepare('DELETE FROM auth_challenges WHERE tokenHash = ?')
          .run(tokenHash);
        return false;
      }

      if (needsSetup) {
        const update = db.prepare(`
          UPDATE users
          SET password = ?
          WHERE id = ? AND password IS NULL
        `).run(newPasswordHash, user.id);

        if (update.changes !== 1) return false;
      } else if (currentUser.password !== user.password) {
        return false;
      }

      db.prepare('DELETE FROM auth_challenges WHERE tokenHash = ?')
        .run(tokenHash);

      db.prepare(`
        INSERT INTO sessions (token, userId, userRole, createdAt, expiresAt)
        VALUES (?, ?, ?, ?, ?)
      `).run(sessionToken, user.id, user.role, createdAt, expiresAt);

      return true;
    });

    if (!finishLogin()) {
      return res.status(401).json({
        success: false,
        message: 'Verifikasi sudah tidak berlaku. Silakan ulangi login.',
      });
    }

    const {
      password: storedPassword,
      ...safeUser
    } = {
      ...user,
      password: newPasswordHash,
    };

    return res.json({
      success: true,
      user: safeUser,
      token: sessionToken,
    });
  } catch (error) {
    console.error('[OTP LOGIN]', error);
    return res.status(500).json({
      success: false,
      message: 'Login gagal diproses.',
    });
  }
}
