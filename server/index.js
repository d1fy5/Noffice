import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';
import multer from 'multer';
import db, { dbGet, dbQuery, dbRun, hashPassword, verifyPassword } from './db.js';
import { requestEmailOtp, verifyEmailOtp, completeOtpLogin } from './otpAuth.js';
import { checkAiStatus, extractDocumentData, scanKtpImage, scanDocumentImage, generateLegalClause, auditCaseData, generateCopilotResponse, sanitizeReply } from './aiEngine.js';
import { extractKtpWithVision } from './visionService.js';
import {
  ktpRateLimiter,
  loginRateLimiter,
  recordLoginFailure,
  clearLoginAccountFailures,
} from './rateLimiter.js';
import { validateAndNormalizeKtp } from './ktpValidator.js';

// Muat variabel lingkungan dari .env jika ada
if (fs.existsSync('.env')) {
  try {
    process.loadEnvFile();
  } catch (err) {
    console.warn('[Server] Notice: .env tidak dimuat otomatis via process.loadEnvFile:', err.message);
  }
}

process.on('uncaughtException', (err) => {
  console.error('[SERVER CAUGHT UNCAUGHT EXCEPTION]', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[SERVER CAUGHT UNHANDLED REJECTION]', reason);
});

const app = express();
const PORT = process.env.PORT || 3005;

// Pastikan folder uploads ada di disk server
const UPLOADS_DIR = path.resolve('server/uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}


// Parser JSON umum dibatasi 5 MB
const generalJsonParser = express.json({ limit: '5mb' });
// Parser JSON khusus untuk endpoint scan KTP dinaikkan ke 12 MB (menampung base64 gambar 8 MB)
const ktpJsonParser = express.json({ limit: '12mb' });

app.use((req, res, next) => {
  // Lewati parser umum jika menuju ke endpoint ekstraksi KTP
  if (req.path === '/api/ktp/extract') {
    return next();
  }
  generalJsonParser(req, res, next);
});

// --- MULTER IN-MEMORY STORAGE UNTUK SCAN KTP (MAKS 8 MB, JPG/PNG/WEBP) ---
const ktpUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 }, // 8 MB
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      const err = new Error('Hanya berkas format JPG, PNG, atau WebP yang diperbolehkan.');
      err.code = 'INVALID_FILE_TYPE';
      cb(err, false);
    }
  },
});

function handleKtpUpload(req, res, next) {
  const contentType = req.headers['content-type'] || '';
  // Jika pengiriman berupa JSON (misalnya base64 string), lewati multer
  if (contentType.includes('application/json')) {
    return next();
  }

  ktpUpload.single('image')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({
          success: false,
          message: 'Ukuran berkas melebihi batas maksimal 8 MB.',
          code: 'FILE_TOO_LARGE',
        });
      }
      return res.status(400).json({
        success: false,
        message: err.message || 'Gagal memproses unggahan berkas.',
        code: err.code || 'UPLOAD_ERROR',
      });
    }
    next();
  });
}

// --- HELPER AUTHENTICATION MIDDLEWARE ---
async function getSessionFromReq(req) {
  const authHeader = req.headers.authorization || '';

  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;

  if (!token || !/^[a-f0-9]{64}$/i.test(token)) {
    return null;
  }

  const session = await dbGet(`
    SELECT s.*
    FROM sessions s
    INNER JOIN users u
      ON u.id = s.userId
     AND u.role = s.userRole
    INNER JOIN employees e
      ON lower(trim(e.email)) = lower(trim(u.email))
    WHERE s.token = ?
      AND s.expiresAt > ?
      AND lower(trim(COALESCE(e.status, ''))) = 'active'
    LIMIT 1
  `, [token, Date.now()]);

  if (!session) {
    await dbRun('DELETE FROM sessions WHERE token = ?', [token]);
    return null;
  }

  return session;
}

async function requireAuth(req, res, next) {
  const session = await getSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ success: false, message: 'Sesi tidak valid atau belum login' });
  }
  req.sessionUser = session;
  next();
}

async function requireAdmin(req, res, next) {
  const session = await getSessionFromReq(req);
  if (!session || session.userRole !== 'admin') {
    return res.status(403).json({ success: false, message: 'Akses ditolak: Hanya Notaris/Admin yang diizinkan' });
  }
  req.sessionUser = session;
  next();
}

// --- ROUTES EMAIL OTP ---
app.post('/api/auth/request-otp', (req, res) => {
  return requestEmailOtp(req, res);
});

app.post('/api/auth/verify-otp', (req, res) => {
  return verifyEmailOtp(req, res);
});

app.post('/api/auth/complete-otp-login', (req, res) => {
  return completeOtpLogin(req, res);
});

// Logout mencabut token di database. Tetap aman dipanggil saat sesi kedaluwarsa.
app.post('/api/auth/logout', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';

    if (/^[a-f0-9]{64}$/i.test(token)) {
      await dbRun('DELETE FROM sessions WHERE token = ?', [token]);
    }

    return res.json({ success: true });
  } catch (error) {
    console.error('[AUTH LOGOUT]', error);
    return res.status(500).json({
      success: false,
      message: 'Logout gagal diproses di server.',
    });
  }
});

// Validasi sesi ketika browser dibuka kembali.
app.get('/api/auth/session', requireAuth, async (req, res) => {
  try {
    const user = await dbGet(
      'SELECT id, email, role, name, department FROM users WHERE id = ?',
      [req.sessionUser.userId]
    );

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Akun tidak ditemukan.',
      });
    }

    return res.json({ success: true, user });
  } catch (error) {
    console.error('[AUTH SESSION]', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memeriksa sesi.',
    });
  }
});

// --- ROUTES AUTH ---

app.post('/api/auth/login', (req, res) => {
  return res.status(410).json({
    success: false,
    code: 'OTP_REQUIRED',
    message: 'Login langsung dinonaktifkan. Silakan gunakan verifikasi OTP email.',
  });
});

// --- ROUTES EMPLOYEES ---

app.get('/api/employees', requireAuth, async (req, res) => {
  try {
    const employees = await dbQuery('SELECT * FROM employees');
    const mapped = employees.map((e) => {
      let firstName = e.firstName;
      let lastName = e.lastName;
      if (!firstName && e.name) {
        const parts = e.name.trim().split(' ');
        firstName = parts[0];
        lastName = parts.slice(1).join(' ') || '';
      }
      return {
        ...e,
        firstName: firstName || '',
        lastName: lastName || '',
        name: e.name || (firstName ? firstName + ' ' + (lastName || '') : '').trim(),
        dateJoined: e.joinDate || e.dateJoined || '2024-01-01',
        status: e.status ? (e.status.charAt(0).toUpperCase() + e.status.slice(1).toLowerCase()) : 'Active',
      };
    });
    res.json(mapped);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


app.post('/api/employees', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};

    const email = typeof body.email === 'string'
      ? body.email.trim().toLowerCase()
      : '';

    const firstName = String(body.firstName || '').trim();
    const lastName = String(body.lastName || '').trim();
    const name = `${firstName} ${lastName}`.trim();
    const department = String(body.department || '').trim();
    const jobTitle = String(body.role || '').trim();

    const statusInput = String(body.status || 'Active').trim().toLowerCase();
    if (!['active', 'inactive'].includes(statusInput)) {
      return res.status(400).json({
        success: false,
        message: 'Status karyawan tidak valid.',
      });
    }

    const status = statusInput === 'active' ? 'Active' : 'Inactive';

    if (
      !firstName ||
      firstName.length > 120 ||
      lastName.length > 120 ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return res.status(400).json({
        success: false,
        message: 'Nama atau alamat email tidak valid.',
      });
    }

    const duplicateEmployee = await dbGet(
      'SELECT id FROM employees WHERE lower(trim(email)) = ?',
      [email]
    );

    const duplicateUser = await dbGet(
      'SELECT id FROM users WHERE lower(trim(email)) = ?',
      [email]
    );

    if (duplicateEmployee || duplicateUser) {
      return res.status(409).json({
        success: false,
        message: 'Email sudah terdaftar.',
      });
    }

    const id = typeof body.id === 'string' &&
      /^[a-zA-Z0-9_-]{1,100}$/.test(body.id)
        ? body.id
        : `emp-${crypto.randomUUID()}`;

    const userId = `usr-${crypto.randomUUID()}`;

    const joinDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.joinDate || ''))
      ? body.joinDate
      : new Date().toISOString().slice(0, 10);

    // Buat data karyawan dan akun login secara atomik.
    // Password NULL berarti akun belum diaktivasi melalui OTP.
    const createEmployeeAndUser = db.transaction(() => {
      db.prepare(`
        INSERT INTO employees
          (id, name, firstName, lastName, email, department, role, status, joinDate)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        name,
        firstName,
        lastName,
        email,
        department,
        jobTitle,
        status,
        joinDate
      );

      db.prepare(`
        INSERT INTO users (id, email, password, role, name, department)
        VALUES (?, ?, NULL, 'employee', ?, ?)
      `).run(
        userId,
        email,
        name,
        department
      );
    });

    createEmployeeAndUser();

    return res.status(201).json({
      success: true,
      id,
      accountCreated: true,
      accountSetupRequired: true,
      message: 'Karyawan masuk whitelist. Aktivasi akun memerlukan verifikasi OTP.',
    });
  } catch (error) {
    if (String(error.code || '').startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({
        success: false,
        message: 'Email atau ID karyawan sudah digunakan.',
      });
    }

    console.error('[EMPLOYEE CREATE]', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menambahkan karyawan.',
    });
  }
});


app.patch('/api/employees/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};

    const existing = await dbGet(
      'SELECT * FROM employees WHERE id = ?',
      [id]
    );

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Karyawan tidak ditemukan.',
      });
    }

    const oldParts = String(existing.name || '').trim().split(/\s+/);
    const oldFirst = existing.firstName || oldParts[0] || '';
    const oldLast = existing.lastName || oldParts.slice(1).join(' ');

    const requestedParts = typeof body.name === 'string'
      ? body.name.trim().split(/\s+/)
      : [];

    const firstName = body.firstName !== undefined
      ? String(body.firstName).trim()
      : (requestedParts[0] || oldFirst);

    const lastName = body.lastName !== undefined
      ? String(body.lastName).trim()
      : (requestedParts.length > 1
          ? requestedParts.slice(1).join(' ')
          : oldLast);

    const name = `${firstName} ${lastName}`.trim();

    const email = body.email === undefined
      ? String(existing.email || '').trim().toLowerCase()
      : String(body.email).trim().toLowerCase();

    const department = body.department === undefined
      ? String(existing.department || '')
      : String(body.department).trim();

    const jobTitle = body.role === undefined
      ? String(existing.role || '')
      : String(body.role).trim();

    const statusInput = body.status === undefined
      ? String(existing.status || 'Active').trim().toLowerCase()
      : String(body.status).trim().toLowerCase();

    if (
      !firstName ||
      firstName.length > 120 ||
      lastName.length > 120 ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !['active', 'inactive'].includes(statusInput) ||
      department.length > 120 ||
      jobTitle.length > 120
    ) {
      return res.status(400).json({
        success: false,
        message: 'Data karyawan tidak valid.',
      });
    }

    const status = statusInput === 'active' ? 'Active' : 'Inactive';

    const linkedUser = await dbGet(
      'SELECT * FROM users WHERE lower(trim(email)) = ?',
      [String(existing.email || '').trim().toLowerCase()]
    );

    // Akun admin tidak boleh dinonaktifkan dari menu karyawan.
    if (linkedUser?.role === 'admin' && status !== 'Active') {
      return res.status(409).json({
        success: false,
        message: 'Akun admin tidak dapat dinonaktifkan dari menu karyawan.',
      });
    }

    const duplicateEmployee = await dbGet(
      'SELECT id FROM employees WHERE lower(trim(email)) = ? AND id <> ?',
      [email, id]
    );

    const targetUser = await dbGet(
      'SELECT id FROM users WHERE lower(trim(email)) = ?',
      [email]
    );

    if (
      duplicateEmployee ||
      (targetUser && (!linkedUser || targetUser.id !== linkedUser.id))
    ) {
      return res.status(409).json({
        success: false,
        message: 'Email sudah digunakan oleh akun lain.',
      });
    }

    const oldEmail = String(existing.email || '').trim().toLowerCase();
    const emailChanged = email !== oldEmail;

    const updateEmployeeAndAccount = db.transaction(() => {
      db.prepare(`
        UPDATE employees
        SET name = ?,
            firstName = ?,
            lastName = ?,
            email = ?,
            department = ?,
            role = ?,
            status = ?
        WHERE id = ?
      `).run(
        name,
        firstName,
        lastName,
        email,
        department,
        jobTitle,
        status,
        id
      );

      if (linkedUser) {
        // Pertahankan role dan password akun yang sudah ada.
        db.prepare(`
          UPDATE users
          SET email = ?, name = ?, department = ?
          WHERE id = ?
        `).run(email, name, department, linkedUser.id);

        if (emailChanged || status === 'Inactive') {
          db.prepare('DELETE FROM sessions WHERE userId = ?')
            .run(linkedUser.id);
        }
      } else {
        // Jika data lama belum memiliki akun, siapkan akun employee.
        db.prepare(`
          INSERT INTO users (id, email, password, role, name, department)
          VALUES (?, ?, NULL, 'employee', ?, ?)
        `).run(
          `usr-${crypto.randomUUID()}`,
          email,
          name,
          department
        );
      }
    });

    updateEmployeeAndAccount();

    return res.json({
      success: true,
      id,
      message: 'Data karyawan dan whitelist berhasil diperbarui.',
    });
  } catch (error) {
    if (String(error.code || '').startsWith('SQLITE_CONSTRAINT')) {
      return res.status(409).json({
        success: false,
        message: 'Email atau data sudah digunakan.',
      });
    }

    console.error('[EMPLOYEE UPDATE]', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal memperbarui karyawan.',
    });
  }
});

app.delete('/api/employees/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await dbGet(
      'SELECT * FROM employees WHERE id = ?',
      [id]
    );

    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Karyawan tidak ditemukan.',
      });
    }

    const linkedUser = await dbGet(
      'SELECT * FROM users WHERE lower(trim(email)) = ?',
      [String(existing.email || '').trim().toLowerCase()]
    );

    if (linkedUser?.role === 'admin') {
      return res.status(409).json({
        success: false,
        message: 'Akun admin tidak boleh dihapus dari menu karyawan.',
      });
    }

    if (linkedUser?.id === req.sessionUser?.userId) {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat menghapus akun yang sedang digunakan.',
      });
    }

    const deleteEmployeeAndAccount = db.transaction(() => {
      if (linkedUser) {
        db.prepare('DELETE FROM sessions WHERE userId = ?')
          .run(linkedUser.id);

        db.prepare('DELETE FROM users WHERE id = ?')
          .run(linkedUser.id);
      }

      db.prepare('DELETE FROM employees WHERE id = ?')
        .run(id);
    });

    deleteEmployeeAndAccount();

    return res.json({
      success: true,
      id,
      message: 'Karyawan dan akses whitelist berhasil dihapus.',
    });
  } catch (error) {
    console.error('[EMPLOYEE DELETE]', error);
    return res.status(500).json({
      success: false,
      message: 'Gagal menghapus karyawan.',
    });
  }
});

// --- ROUTES DOCUMENTS (DENGAN REAL UPLOAD & DOWNLOAD FILE) ---
app.get('/api/documents', requireAuth, async (req, res) => {
  try {
    const documents = await dbQuery('SELECT * FROM documents ORDER BY dateTs DESC');
    res.json(documents);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create Document metadata + Simpan file fisik (base64)
app.post('/api/documents', requireAuth, async (req, res) => {
  try {
    const { id, title, description, category, author, size, sizeBytes, date, dateTs, status, type, dept, fileData, originalFilename, mimeType, caseId, clientId, aktaNumber } = req.body;
    
    let storedFilename = null;
    let ocrContent = req.body.ocrContent || '';

    // Simpan file fisik ke folder server/uploads/ jika fileData disertakan
    if (fileData) {
      const cleanBase64 = fileData.replace(/^data:.*?;base64,/, '');
      const buffer = Buffer.from(cleanBase64, 'base64');
      const safeName = (originalFilename || title || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
      storedFilename = `${Date.now()}-${safeName}`;
      const fullPath = path.join(UPLOADS_DIR, storedFilename);
      fs.writeFileSync(fullPath, buffer);

      // Otomatis Scan OCR jika berkas berupa gambar atau teks untuk pencarian isi berkas
      const lowerType = (type || '').toLowerCase();
      const lowerMime = (mimeType || '').toLowerCase();
      if (lowerMime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'bmp'].includes(lowerType)) {
        try {
          console.log('[DOCUMENT OCR] Scanning uploaded image text for full-text search...');
          const scannedText = await scanDocumentImage(buffer);
          if (scannedText && scannedText.trim()) {
            ocrContent = scannedText.trim();
            console.log('[DOCUMENT OCR] Successfully scanned', ocrContent.length, 'characters.');
          }
        } catch (ocrErr) {
          console.warn('[DOCUMENT OCR] Image scan warning:', ocrErr.message);
        }
      } else if (lowerMime.startsWith('text/') || ['txt', 'csv', 'md', 'json', 'html', 'xml'].includes(lowerType)) {
        try {
          ocrContent = buffer.toString('utf8');
        } catch (e) {}
      } else if (lowerType === 'pdf') {
        try {
          const rawStr = buffer.toString('binary');
          const strings = [];
          const matches = rawStr.match(/\(([^)]{2,})\)/g);
          if (matches) {
            matches.forEach(m => {
              const clean = m.replace(/[()]/g, '').trim();
              if (clean.length > 2 && /[a-zA-Z0-9]/.test(clean)) strings.push(clean);
            });
            if (strings.length > 5) ocrContent = strings.join(' ');
          }
        } catch (e) {}
      }
    }

    await dbRun(
      'INSERT INTO documents (id, title, description, category, author, size, sizeBytes, date, dateTs, status, type, dept, storedFilename, originalFilename, mimeType, caseId, clientId, aktaNumber, ocrContent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, title, description, category, author, size, sizeBytes, date, dateTs, status || 'pending', type, dept, storedFilename, originalFilename || title, mimeType || 'application/octet-stream', caseId || null, clientId || null, aktaNumber || null, ocrContent || null]
    );

    res.json({ success: true, id, storedFilename, ocrContent });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Download File Fisik Dokumen
app.get('/api/documents/:id/download', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const doc = await dbGet('SELECT * FROM documents WHERE id = ?', [id]);

    if (!doc) {
      return res.status(404).json({ success: false, message: 'Dokumen tidak ditemukan di database' });
    }

    if (!doc.storedFilename) {
      return res.status(404).json({ success: false, message: 'File fisik belum pernah diunggah untuk dokumen ini (metadata saja).' });
    }

    const filePath = path.resolve(UPLOADS_DIR, doc.storedFilename);
    const relativePath = path.relative(UPLOADS_DIR, filePath);

    if (
      !relativePath ||
      relativePath.startsWith('..') ||
      path.isAbsolute(relativePath)
    ) {
      return res.status(400).json({
        success: false,
        message: 'Akses path dokumen tidak valid'
      });
    }
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, message: 'File tidak ditemukan di storage server.' });
    }

    const filename = doc.originalFilename || doc.title || 'dokumen.pdf';
    res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
    const isInline = (doc.mimeType && doc.mimeType.startsWith('image/')) || req.query.view === '1' || req.query.preview === '1';
    res.setHeader('Content-Disposition', `${isInline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(filename)}"`);
    
    fs.createReadStream(filePath).pipe(res);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Update dokumen status (approve/decline) - Menggunakan requireAdmin
app.patch('/api/documents/:id/status', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const VALID_STATUSES = ['pending', 'approved', 'rejected'];
    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: 'Status tidak valid' });
    }

    const document = await dbGet('SELECT id FROM documents WHERE id = ?', [id]);
    if (!document) {
      return res.status(404).json({ success: false, message: 'Dokumen tidak ditemukan' });
    }

    await dbRun('UPDATE documents SET status = ? WHERE id = ?', [status, id]);
    res.json({ success: true, id, status });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

app.patch('/api/documents/:id/trash', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { trashedBy } = req.body;
    await dbRun('UPDATE documents SET isTrashed = 1, trashedAt = ?, trashedBy = ? WHERE id = ?', [
      new Date().toISOString(),
      trashedBy || 'User',
      id
    ]);
    res.json({ success: true, id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.patch('/api/documents/:id/restore', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    await dbRun('UPDATE documents SET isTrashed = 0, trashedAt = NULL, trashedBy = NULL WHERE id = ?', [id]);
    res.json({ success: true, id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/documents/:id/permanent', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    const doc = await dbGet('SELECT storedFilename FROM documents WHERE id = ?', [id]);
    if (doc && doc.storedFilename) {
      const filePath = path.resolve(UPLOADS_DIR, doc.storedFilename);
      if (filePath.startsWith(UPLOADS_DIR) && fs.existsSync(filePath)) {
        try { fs.unlinkSync(filePath); } catch (e) {}
      }
    }

    await dbRun('DELETE FROM documents WHERE id = ?', [id]);
    res.json({ success: true, id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/documents/trash/empty', requireAdmin, async (req, res) => {
  try {
    const trashedDocs = await dbQuery('SELECT storedFilename FROM documents WHERE isTrashed = 1');
    for (const doc of trashedDocs) {
      if (doc.storedFilename) {
        const filePath = path.resolve(UPLOADS_DIR, doc.storedFilename);
        if (filePath.startsWith(UPLOADS_DIR) && fs.existsSync(filePath)) {
          try { fs.unlinkSync(filePath); } catch (e) {}
        }
      }
    }

    await dbRun('DELETE FROM documents WHERE isTrashed = 1');
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- ROUTES CLIENTS (Klien Notaris) ---
app.get('/api/clients', requireAuth, async (req, res) => {
  try {
    const clients = await dbQuery('SELECT * FROM clients ORDER BY createdAt DESC');
    res.json(clients);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/clients', requireAuth, async (req, res) => {
  try {
    const { id, nik, name, birthdate, address, phone, email, job, createdAt, ktpImage } = req.body;
    await dbRun(
      'INSERT INTO clients (id, nik, name, birthdate, address, phone, email, job, createdAt, ktpImage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, nik, name, birthdate, address, phone, email, job, createdAt || new Date().toISOString().split('T')[0], ktpImage || null]
    );
    res.json({ success: true, id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/clients/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { nik, name, birthdate, address, phone, email, job, ktpImage } = req.body;
    if (ktpImage !== undefined) {
      await dbRun(
        'UPDATE clients SET nik = ?, name = ?, birthdate = ?, address = ?, phone = ?, email = ?, job = ?, ktpImage = ? WHERE id = ?',
        [nik, name, birthdate, address, phone, email, job, ktpImage, id]
      );
    } else {
      await dbRun(
        'UPDATE clients SET nik = ?, name = ?, birthdate = ?, address = ?, phone = ?, email = ?, job = ? WHERE id = ?',
        [nik, name, birthdate, address, phone, email, job, id]
      );
    }
    res.json({ success: true, id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/clients/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    await dbRun('DELETE FROM clients WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- ROUTES CASES (Permohonan / Kasus Notaris) ---
app.get('/api/cases', requireAuth, async (req, res) => {
  try {
    const cases = await dbQuery('SELECT * FROM cases ORDER BY createdAt DESC');
    const items = await dbQuery('SELECT * FROM checklist_items');
    
    const result = cases.map(c => ({
      ...c,
      checklist: items.filter(i => i.caseId === c.id)
    }));
    
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/cases', requireAuth, async (req, res) => {
  try {
    const { id, caseNumber, clientId, serviceType, status, assignedTo, notes, createdAt, estimatedAt, checklist, aktaNumber, landAddress } = req.body;
    await dbRun(
      'INSERT INTO cases (id, caseNumber, clientId, serviceType, status, assignedTo, notes, createdAt, estimatedAt, aktaNumber, landAddress) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, caseNumber, clientId, serviceType, status || 'berkas_masuk', assignedTo, notes, createdAt || new Date().toISOString().split('T')[0], estimatedAt, aktaNumber || '', landAddress || '']
    );

    if (checklist && Array.isArray(checklist)) {
      for (const item of checklist) {
        await dbRun(
          'INSERT INTO checklist_items (id, caseId, itemName, isChecked) VALUES (?, ?, ?, ?)',
          [item.id || 'chk-' + Date.now() + Math.random().toString(36).substring(2, 6), id, item.itemName || item, item.isChecked ? 1 : 0]
        );
      }
    }

    res.json({ success: true, id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update Case Status
app.patch('/api/cases/:id/status', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, changedBy } = req.body;

    const VALID_STATUSES = [
      'berkas_masuk', 'draf_akta', 'ttd',
      'proses_npwp', 'pendaftaran_ahu', 'siup_nib',
      'bphtb', 'pph', 'cek_plot', 'znt',
      'sk_jadi', 'akta_jadi', 'pendaftaran_bpn',
      'diambil', 'belum_diambil', 'rejected',
      'kurang', 'lengkap', 'draft', 'selesai', 'ahu_bpn', 'salinan_selesai', 'arsip',
      'pending', 'review',
    ];
    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, message: 'Status tidak valid' });
    }

    const existingCase = await dbGet('SELECT status, caseNumber FROM cases WHERE id = ?', [id]);
    if (!existingCase) {
      return res.status(404).json({ success: false, message: 'Kasus tidak ditemukan' });
    }

    const oldStatus = existingCase.status;
    await dbRun('UPDATE cases SET status = ? WHERE id = ?', [status, id]);

    const logId = 'log-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6);
    const timestamp = new Date().toISOString();
    const actor = changedBy || 'Sistem';
    const action = `Status diubah dari "${oldStatus}" menjadi "${status}" oleh ${actor}`;
    await dbRun(
      'INSERT INTO case_logs (id, caseId, action, changedBy, oldStatus, newStatus, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [logId, id, action, actor, oldStatus, status, timestamp]
    );

    res.json({ success: true, id, status, logId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET Log Riwayat Perubahan Status Kasus
app.get('/api/cases/:id/logs', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const logs = await dbQuery(
      'SELECT * FROM case_logs WHERE caseId = ? ORDER BY timestamp DESC',
      [id]
    );
    res.json(logs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update Case Details
app.put('/api/cases/:id/details', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { notaryFee, taxFee, pnbpFee, paymentStatus, appointmentDate, appointmentTime, notes } = req.body;
    await dbRun(
      'UPDATE cases SET notaryFee = ?, taxFee = ?, pnbpFee = ?, paymentStatus = ?, appointmentDate = ?, appointmentTime = ?, notes = ? WHERE id = ?',
      [notaryFee || 0, taxFee || 0, pnbpFee || 0, paymentStatus || 'unpaid', appointmentDate || '', appointmentTime || '', notes || '', id]
    );
    res.json({ success: true, id });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.patch('/api/cases/:id/checklist', requireAuth, async (req, res) => {
  try {
    const { itemId, isChecked } = req.body;
    await dbRun('UPDATE checklist_items SET isChecked = ?, checkedAt = ? WHERE id = ?', [
      isChecked ? 1 : 0,
      isChecked ? new Date().toISOString() : null,
      itemId
    ]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

function toRomanMonth(monthZeroIndexed) {
  const roman = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
  return roman[monthZeroIndexed] || 'I';
}

// Generate Nomor Akta Otomatis - Menggunakan requireAdmin
app.post('/api/cases/:id/generate-akta', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { aktaFormat, serviceType } = req.body || {};

    const now = new Date();
    const currentYear = now.getFullYear();
    const romanMonth = toRomanMonth(now.getMonth());
    const paddedMonth = String(now.getMonth() + 1).padStart(2, '0');
    const shortYear = String(currentYear).slice(-2);

    let row = await dbGet('SELECT lastNumber FROM akta_counter WHERE year = ?', [currentYear]);
    let nextNum = 1;
    if (row) {
      nextNum = row.lastNumber + 1;
      await dbRun('UPDATE akta_counter SET lastNumber = ? WHERE year = ?', [nextNum, currentYear]);
    } else {
      await dbRun('INSERT INTO akta_counter (year, lastNumber) VALUES (?, ?)', [currentYear, nextNum]);
    }

    const format = aktaFormat || 'No. {no}/{bulanRomawi}/{tahun}';
    const aktaNumber = format
      .replace(/\{no\}/g, nextNum)
      .replace(/\{bulanRomawi\}/g, romanMonth)
      .replace(/\{bulan\}/g, paddedMonth)
      .replace(/\{tahun\}/g, currentYear)
      .replace(/\{tahunPendek\}/g, shortYear)
      .replace(/\{jenisAkta\}/g, serviceType || '');

    await dbRun('UPDATE cases SET aktaNumber = ? WHERE id = ?', [aktaNumber, id]);

    res.json({ success: true, aktaNumber });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- ROUTES LOCAL AI NOTARY ENGINE ---
app.get('/api/ai/status', requireAuth, async (req, res) => {
  try {
    const status = await checkAiStatus();
    res.json(status);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/ai/extract', requireAuth, async (req, res) => {
  try {
    const { text } = req.body;
    const result = await extractDocumentData(text);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/ai/scan-ktp', requireAuth, async (req, res) => {
  try {
    const { image, rawImage } = req.body;
    const result = await scanKtpImage(image, rawImage);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- ROUTE PROXY VISION AI KTP (LANGKAH 1 & 2) ---
// Menerima multipart/form-data (field: 'image') atau application/json { image: base64, mimeType }
app.post('/api/ktp/extract', requireAuth, ktpRateLimiter, ktpJsonParser, handleKtpUpload, async (req, res) => {
  try {
    let imageBuffer = null;
    let mimeType = 'image/jpeg';

    if (req.file) {
      imageBuffer = req.file.buffer;
      mimeType = req.file.mimetype;
    } else if (req.body && req.body.image) {
      const rawImage = req.body.image;
      if (typeof rawImage !== 'string') {
        return res.status(400).json({
          success: false,
          message: 'Format payload gambar base64 tidak valid.',
          code: 'INVALID_PAYLOAD',
        });
      }

      // Parsing data URL jika dikirim sebagai base64 string lengkap
      const dataUriMatch = rawImage.match(/^data:([^;,]+)(?:;charset=[^;,]+)?(?:;base64)?,(.*)$/);
      let base64Data = rawImage;
      if (dataUriMatch) {
        mimeType = dataUriMatch[1];
        base64Data = dataUriMatch[2];
      } else if (req.body.mimeType) {
        mimeType = req.body.mimeType;
      }

      // Validasi MIME type
      const allowedMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
      if (!allowedMimes.includes(mimeType)) {
        return res.status(400).json({
          success: false,
          message: 'Hanya format gambar JPG, PNG, atau WebP yang diperbolehkan.',
          code: 'INVALID_FILE_TYPE',
        });
      }

      imageBuffer = Buffer.from(base64Data, 'base64');
      if (imageBuffer.length > 8 * 1024 * 1024) {
        return res.status(400).json({
          success: false,
          message: 'Ukuran berkas melebihi batas maksimal 8 MB.',
          code: 'FILE_TOO_LARGE',
        });
      }
    }

    if (!imageBuffer || imageBuffer.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Tidak ada berkas gambar KTP yang dikirimkan. Gunakan multipart (field: image) atau JSON { image: base64 }.',
        code: 'IMAGE_MISSING',
      });
    }

    // Ekstraksi Vision AI Percobaan Pertama
    let result = await extractKtpWithVision({ imageBuffer, mimeType });
    if (!result.success) {
      const statusCode = result.code === 'TIMEOUT' ? 504 : result.code === 'API_KEY_MISSING' ? 503 : 500;
      return res.status(statusCode).json(result);
    }

    // Validasi dan normalisasi data dari Vision AI (Langkah 2)
    let validated = validateAndNormalizeKtp(result.rawVisionData);

    // Mode Verifikasi NIK (env KTP_VERIFY_NIK=true): jika NIK gagal validasi, panggil API sekali lagi (max 1 retry)
    const verifyNikEnabled = process.env.KTP_VERIFY_NIK === 'true' || process.env.KTP_VERIFY_NIK === '1';
    let retried = false;

    if (verifyNikEnabled && validated.fieldStatus.nik === 'invalid') {
      console.log('[VisionAI] NIK invalid pada ekstraksi pertama, menjalankan retry verifikasi (maks 1 kali)...');
      const retryResult = await extractKtpWithVision({ imageBuffer, mimeType });
      if (retryResult.success) {
        retried = true;
        const retryValidated = validateAndNormalizeKtp(retryResult.rawVisionData);
        if (retryValidated.fieldStatus.nik === 'ok') {
          console.log('[VisionAI] Retry verifikasi BERHASIL: NIK lolos validasi pada percobaan kedua.');
          validated = retryValidated;
          result = retryResult;
        } else {
          console.log('[VisionAI] Retry verifikasi SELESAI: NIK tetap invalid.');
        }
      }
    }

    res.json({
      success: true,
      data: validated.data,
      fieldStatus: validated.fieldStatus,
      imageQuality: validated.imageQuality,
      message: validated.message,
      provider: result.provider,
      model: result.model,
      durationMs: result.durationMs,
      apiDurationMs: result.apiDurationMs,
      resizeDurationMs: result.resizeDurationMs,
      retried,
    });
  } catch (error) {
    console.error('[KTP Extract API Error]', error.message);
    res.status(500).json({
      success: false,
      message: 'Terjadi kesalahan internal server saat memproses KTP: ' + error.message,
      code: 'SERVER_ERROR',
    });
  }
});

app.post('/api/ai/draft-clause', requireAuth, async (req, res) => {
  try {
    const { serviceType, parameters } = req.body;
    const result = await generateLegalClause(serviceType, parameters);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/ai/audit-case', requireAuth, async (req, res) => {
  try {
    const { caseData, clientData } = req.body;
    const result = await auditCaseData(caseData, clientData);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/ai/chat', requireAuth, async (req, res) => {
  try {
    const { message, contextData } = req.body;
    const result = await generateCopilotResponse(message, contextData, {
      role: req.sessionUser?.userRole || 'employee',
      userId: req.sessionUser?.userId,
      token: req.sessionUser?.token,
    });
    const reply = sanitizeReply(typeof result === 'string' ? result : result.reply);
    const intent = typeof result === 'object' ? result.intent : undefined;
    const meta = typeof result === 'object' ? result.meta : undefined;
    res.json({ success: true, reply, intent, meta });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- ROUTES SYSTEM BACKUP (DENGAN AUTENTIKASI ADMIN) ---
app.get('/api/system/backup', requireAdmin, (req, res) => {
  try {
    const dbPath = path.resolve('server/database.sqlite');
    if (fs.existsSync(dbPath)) {
      const filename = `noffice-backup-${new Date().toISOString().slice(0, 10)}.sqlite`;
      res.setHeader('Content-Type', 'application/x-sqlite3');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      fs.createReadStream(dbPath).pipe(res);
    } else {
      res.status(404).json({ error: 'Database file not found' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- FRONTEND PRODUCTION ---
const DIST_DIR = path.resolve('dist');

app.use(express.static(DIST_DIR));

app.get('/{*splat}', (req, res, next) => {
  if (req.path === '/api' || req.path.startsWith('/api/')) {
    return next();
  }

  res.sendFile(path.join(DIST_DIR, 'index.html'), (err) => {
    if (err) next(err);
  });
});

// --- START SERVER (BIND KE 0.0.0.0 UNTUK AKSES LAN) ---
app.listen(PORT, '127.0.0.1', () => {
  console.log(`====================================================`);
  console.log(` Noffice Backend Server Running Successfully!`);
  console.log(` - Akses Lokal:   http://localhost:${PORT}`);
  
  // Dapatkan IP LAN lokal
  const networkInterfaces = os.networkInterfaces();
  for (const interfaceName of Object.keys(networkInterfaces)) {
    for (const iface of networkInterfaces[interfaceName]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        console.log(` - Akses LAN Wi-Fi: http://${iface.address}:${PORT}`);
      }
    }
  }
  console.log(`====================================================`);
});



