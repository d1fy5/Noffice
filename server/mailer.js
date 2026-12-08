import nodemailer from 'nodemailer';

let cachedTransporter = null;
let cachedConfigKey = null;

function getTransporter() {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';
  const from = (process.env.SMTP_FROM || user).trim();

  if (!host || !user || !pass || !from) {
    throw new Error('Konfigurasi SMTP belum lengkap.');
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port SMTP tidak valid.');
  }

  const secure =
    String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' ||
    port === 465;

  const configKey = JSON.stringify({
    host, port, user, pass, from, secure
  });

  if (cachedTransporter && cachedConfigKey === configKey) {
    return { transporter: cachedTransporter, from };
  }

  cachedTransporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
    requireTLS: !secure,
    tls: { minVersion: 'TLSv1.2' },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });

  cachedConfigKey = configKey;

  return { transporter: cachedTransporter, from };
}

export async function sendOtpEmail(to, code) {
  if (
    typeof to !== 'string' ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) ||
    typeof code !== 'string' ||
    !/^\d{6}$/.test(code)
  ) {
    throw new Error('Alamat email atau kode OTP tidak valid.');
  }

  const { transporter, from } = getTransporter();

  await transporter.sendMail({
    from: {
      name: 'Noffice',
      address: from,
    },
    to,
    subject: 'Kode Verifikasi Noffice',
    text: `Kode verifikasi Noffice Anda adalah ${code}. Kode berlaku selama 10 menit. Jangan bagikan kode ini kepada siapa pun.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto">
        <h2>Verifikasi Noffice</h2>
        <p>Gunakan kode berikut untuk melanjutkan proses login:</p>
        <div style="font-size:30px;font-weight:bold;letter-spacing:8px;padding:16px 0">
          ${code}
        </div>
        <p>Kode berlaku selama <strong>10 menit</strong>.</p>
        <p>Jangan bagikan kode ini kepada siapa pun.</p>
        <small>Pesan otomatis dari Noffice. Jangan membalas email ini.</small>
      </div>
    `,
  });
}
