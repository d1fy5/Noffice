import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import crypto from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const dbPath = join(__dirname, 'database.sqlite');

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Password hashing: scrypt dengan salt acak per akun.
const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const PASSWORD_KEY_LENGTH = 64;
const LEGACY_PASSWORD_SALT = 'noffice_notary_salt_2026';

export function hashPassword(password) {
  if (
    typeof password !== 'string' ||
    password.length < 8 ||
    password.length > 1024
  ) {
    throw new Error('Password harus terdiri dari 8 sampai 1024 karakter.');
  }

  const salt = crypto.randomBytes(16);
  const derivedKey = crypto.scryptSync(password, salt, PASSWORD_KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 128 * 1024 * 1024,
  });

  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derivedKey.toString('hex')}`;
}

export function verifyPassword(password, encodedHash) {
  if (typeof password !== 'string' || typeof encodedHash !== 'string') {
    return false;
  }

  const parts = encodedHash.split('$');

  // Hash baru menggunakan scrypt.
  if (parts.length === 6 && parts[0] === 'scrypt') {
    const [, n, r, p, saltHex, keyHex] = parts;

    if (
      n !== String(SCRYPT_N) ||
      r !== String(SCRYPT_R) ||
      p !== String(SCRYPT_P) ||
      !/^[a-f0-9]{32}$/i.test(saltHex) ||
      !/^[a-f0-9]{128}$/i.test(keyHex)
    ) {
      return false;
    }

    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(keyHex, 'hex');
    const actual = crypto.scryptSync(password, salt, PASSWORD_KEY_LENGTH, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: 128 * 1024 * 1024,
    });

    return crypto.timingSafeEqual(actual, expected);
  }

  // Kompatibilitas sementara dengan hash PBKDF2 lama.
  if (!/^[a-f0-9]{128}$/i.test(encodedHash)) {
    return false;
  }

  const expected = Buffer.from(encodedHash, 'hex');
  const actual = crypto.pbkdf2Sync(
    password,
    LEGACY_PASSWORD_SALT,
    1000,
    PASSWORD_KEY_LENGTH,
    'sha512'
  );

  return crypto.timingSafeEqual(actual, expected);
}

// Buka koneksi ke SQLite (better-sqlite3 synchronous API)
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
console.log('Connected to SQLite database.');

// Inisialisasi Tabel
function initDb() {
  // Tabel Users
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE,
    password TEXT,
    role TEXT,
    name TEXT,
    department TEXT
  )`);

  // Tabel Employees
  db.exec(`CREATE TABLE IF NOT EXISTS employees (
    id TEXT PRIMARY KEY,
    name TEXT,
    email TEXT,
    department TEXT,
    role TEXT,
    status TEXT,
    joinDate TEXT
  )`);

  // Tabel Documents (dengan persisitas Trash)
  db.exec(`CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    title TEXT,
    description TEXT,
    category TEXT,
    author TEXT,
    size TEXT,
    sizeBytes INTEGER,
    date TEXT,
    dateTs INTEGER,
    status TEXT,
    type TEXT,
    dept TEXT,
    caseId TEXT,
    clientId TEXT,
    aktaNumber TEXT,
    isTrashed INTEGER DEFAULT 0,
    trashedAt TEXT,
    trashedBy TEXT
  )`);

  // Tabel Clients (Klien Notaris)
  db.exec(`CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY,
    nik TEXT UNIQUE,
    name TEXT,
    birthdate TEXT,
    address TEXT,
    phone TEXT,
    email TEXT,
    job TEXT,
    ktpImage TEXT,
    createdAt TEXT
  )`);

  // Tabel Cases (dengan Financial Billing & Appointment Penjualan)
  db.exec(`CREATE TABLE IF NOT EXISTS cases (
    id TEXT PRIMARY KEY,
    caseNumber TEXT UNIQUE,
    clientId TEXT,
    serviceType TEXT,
    status TEXT,
    assignedTo TEXT,
    notes TEXT,
    createdAt TEXT,
    estimatedAt TEXT,
    aktaNumber TEXT,
    landAddress TEXT,
    notaryFee INTEGER DEFAULT 0,
    taxFee INTEGER DEFAULT 0,
    pnbpFee INTEGER DEFAULT 0,
    paymentStatus TEXT DEFAULT 'unpaid',
    appointmentDate TEXT,
    appointmentTime TEXT
  )`);

  // Tabel Checklist Items (Persyaratan Dokumen Per Kasus)
  db.exec(`CREATE TABLE IF NOT EXISTS checklist_items (
    id TEXT PRIMARY KEY,
    caseId TEXT,
    itemName TEXT,
    isChecked INTEGER,
    checkedAt TEXT
  )`);

  // Tabel Counter Nomor Akta
  db.exec(`CREATE TABLE IF NOT EXISTS akta_counter (
    year INTEGER PRIMARY KEY,
    lastNumber INTEGER
  )`);

  // Tabel Log Riwayat Perubahan Status Kasus
  db.exec(`CREATE TABLE IF NOT EXISTS case_logs (
    id TEXT PRIMARY KEY,
    caseId TEXT NOT NULL,
    action TEXT NOT NULL,
    changedBy TEXT NOT NULL,
    oldStatus TEXT,
    newStatus TEXT,
    timestamp TEXT NOT NULL
  )`);

  // Tabel Sessions (Token Autentikasi Pengguna)
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    userId TEXT NOT NULL,
    userRole TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    expiresAt INTEGER
  )`);

  // Migrasi aman untuk database yang sudah memiliki sesi lama.
  try {
    db.exec('ALTER TABLE sessions ADD COLUMN expiresAt INTEGER');
  } catch (error) {
    // Kolom sudah tersedia.
  }

  const sessionsWithoutExpiry = db.prepare(`
    SELECT token, createdAt
    FROM sessions
    WHERE expiresAt IS NULL OR expiresAt <= 0
  `).all();

  const updateSessionExpiry = db.prepare(`
    UPDATE sessions SET expiresAt = ? WHERE token = ?
  `);

  for (const session of sessionsWithoutExpiry) {
    const createdTime = Date.parse(session.createdAt);
    const expiresAt = Number.isFinite(createdTime)
      ? createdTime + SESSION_TTL_MS
      : Date.now() + SESSION_TTL_MS;

    updateSessionExpiry.run(expiresAt, session.token);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
    ON sessions(expiresAt)
  `);

  // OTP email: hanya menyimpan HMAC hash, bukan kode asli.
  db.exec(`CREATE TABLE IF NOT EXISTS email_otps (
    email TEXT PRIMARY KEY,
    codeHash TEXT NOT NULL,
    expiresAt INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    createdAt INTEGER NOT NULL
  )`);

  // Token sementara setelah OTP berhasil diverifikasi.
  db.exec(`CREATE TABLE IF NOT EXISTS auth_challenges (
    tokenHash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expiresAt INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    createdAt INTEGER NOT NULL
  )`);

  // Catatan permintaan OTP untuk pembatasan pengiriman.
  db.exec(`CREATE TABLE IF NOT EXISTS otp_send_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    clientIp TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  )`);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_otp_send_email_time
    ON otp_send_logs(email, createdAt)`);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_otp_send_ip_time
    ON otp_send_logs(clientIp, createdAt)`);

  // Migration safe check for legacy DBs
  try { db.exec(`ALTER TABLE cases ADD COLUMN notaryFee INTEGER DEFAULT 0`); } catch(e) {}
  try { db.exec(`ALTER TABLE cases ADD COLUMN taxFee INTEGER DEFAULT 0`); } catch(e) {}
  try { db.exec(`ALTER TABLE cases ADD COLUMN pnbpFee INTEGER DEFAULT 0`); } catch(e) {}
  try { db.exec(`ALTER TABLE cases ADD COLUMN paymentStatus TEXT DEFAULT 'unpaid'`); } catch(e) {}
  try { db.exec(`ALTER TABLE cases ADD COLUMN appointmentDate TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE cases ADD COLUMN appointmentTime TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE cases ADD COLUMN landAddress TEXT`); } catch(e) {} // kolom baru

  try { db.exec(`ALTER TABLE clients ADD COLUMN ktpImage TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN isTrashed INTEGER DEFAULT 0`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN trashedAt TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN trashedBy TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN storedFilename TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN originalFilename TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN mimeType TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN caseId TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN clientId TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN aktaNumber TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE documents ADD COLUMN ocrContent TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE employees ADD COLUMN firstName TEXT`); } catch(e) {}
  try { db.exec(`ALTER TABLE employees ADD COLUMN lastName TEXT`); } catch(e) {}
  // Migration untuk case_logs (jika DB lama tidak punya)
  try { db.exec(`CREATE TABLE IF NOT EXISTS case_logs (id TEXT PRIMARY KEY, caseId TEXT NOT NULL, action TEXT NOT NULL, changedBy TEXT NOT NULL, oldStatus TEXT, newStatus TEXT, timestamp TEXT NOT NULL)`); } catch(e) {}


}

initDb();

// Wrapper untuk Promise (agar kompatibel dengan kode async/await yang sudah ada di server/index.js)
export const dbQuery = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    try {
      const stmt = db.prepare(sql);
      const rows = stmt.all(...params);
      resolve(rows);
    } catch (err) {
      reject(err);
    }
  });
};

export const dbRun = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    try {
      const stmt = db.prepare(sql);
      const result = stmt.run(...params);
      resolve({ id: result.lastInsertRowid, changes: result.changes });
    } catch (err) {
      reject(err);
    }
  });
};

export const dbGet = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    try {
      const stmt = db.prepare(sql);
      const row = stmt.get(...params);
      resolve(row);
    } catch (err) {
      reject(err);
    }
  });
};

export default db;
