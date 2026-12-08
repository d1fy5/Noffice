import { useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../store/AuthContext.jsx';
import Button from '../components/Button.jsx';
import LogoMark from '../components/LogoMark.jsx';
import { useToast } from '../store/hooks.js';

export default function Login() {
  const {
    requestOtp,
    verifyOtp,
    login
  } = useAuth();

  const { notify } = useToast();
  const navigate = useNavigate();
  const location = useLocation();

  const [step, setStep] = useState('email');
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [challenge, setChallenge] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordSetupRequired, setPasswordSetupRequired] = useState(false);
  const [loading, setLoading] = useState(false);

  const from = location.state?.from?.pathname || '/dashboard';

  const handleRequestOtp = async (e) => {
    e.preventDefault();

    const normalizedEmail = email.trim().toLowerCase();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      notify('Masukkan alamat email yang valid.', 'error');
      return;
    }

    setLoading(true);

    try {
      const result = await requestOtp(normalizedEmail);

      if (!result.success) {
        notify(result.message || 'Permintaan OTP gagal.', 'error');
        return;
      }

      setEmail(normalizedEmail);
      setOtp('');
      setStep('otp');

      notify(
        'Jika email terdaftar dan aktif, kode verifikasi akan dikirim ke alamat tersebut.',
        'success'
      );
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (e) => {
    e.preventDefault();

    if (!/^\d{6}$/.test(otp)) {
      notify('Masukkan kode OTP 6 digit.', 'error');
      return;
    }

    setLoading(true);

    try {
      const result = await verifyOtp(email, otp);

      if (!result.success || !result.challenge) {
        notify(result.message || 'Kode OTP tidak valid.', 'error');
        return;
      }

      setChallenge(result.challenge);
      setPasswordSetupRequired(Boolean(result.passwordSetupRequired));
      setPassword('');
      setConfirmPassword('');
      setStep('password');

      notify('Email berhasil diverifikasi.', 'success');
    } finally {
      setLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (loading) return;

    setLoading(true);

    try {
      const result = await requestOtp(email);

      if (result.success) {
        setOtp('');
        notify(
          'Jika email terdaftar dan aktif, kode baru akan dikirim. Periksa kotak masuk email.',
          'success'
        );
      } else {
        notify(result.message || 'Gagal meminta OTP baru.', 'error');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleCompleteLogin = async (e) => {
    e.preventDefault();

    if (!challenge) {
      notify('Verifikasi email perlu diulang.', 'error');
      return;
    }

    if (!password) {
      notify('Masukkan kata sandi.', 'error');
      return;
    }

    if (passwordSetupRequired) {
      if (password.length < 8) {
        notify('Kata sandi pertama minimal 8 karakter.', 'error');
        return;
      }

      if (password !== confirmPassword) {
        notify('Konfirmasi kata sandi tidak cocok.', 'error');
        return;
      }
    }

    setLoading(true);

    try {
      const result = await login(challenge, password);

      if (result.success) {
        notify('Berhasil login!', 'success');
        navigate(from, { replace: true });
      } else {
        notify(result.message || 'Login gagal.', 'error');
      }
    } finally {
      setLoading(false);
    }
  };

  const restartLogin = () => {
    setStep('email');
    setOtp('');
    setChallenge('');
    setPassword('');
    setConfirmPassword('');
    setPasswordSetupRequired(false);
  };

  const heading = step === 'email'
    ? 'Selamat Datang Kembali'
    : step === 'otp'
      ? 'Verifikasi Email'
      : passwordSetupRequired
        ? 'Buat Kata Sandi'
        : 'Masukkan Kata Sandi';

  const subtitle = step === 'email'
    ? 'Masukkan email kantor untuk memulai login.'
    : step === 'otp'
      ? `Masukkan kode 6 digit yang dikirim ke ${email}.`
      : passwordSetupRequired
        ? 'Email terverifikasi. Buat kata sandi Noffice untuk akun Anda.'
        : 'Email terverifikasi. Masukkan kata sandi Noffice Anda.';

  return (
    <div className="login-container">
      <div className="login-box card">
        <div className="login-header">
          <div className="login-logo">
            <LogoMark size={46} className="logo-icon" />
            <span>Noffice</span>
          </div>

          <h2>{heading}</h2>
          <p className="login-subtitle">{subtitle}</p>
        </div>

        {step === 'email' && (
          <form onSubmit={handleRequestOtp} className="login-form">
            <div className="form-group">
              <label htmlFor="login-email">Email kantor</label>
              <input
                id="login-email"
                type="email"
                className="form-control"
                placeholder="nama@email.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
                autoComplete="username"
                required
              />
            </div>

            <Button
              variant="primary"
              className="btn-full"
              type="submit"
              disabled={loading}
            >
              {loading ? 'Memproses...' : 'Kirim Kode OTP'}
            </Button>
          </form>
        )}

        {step === 'otp' && (
          <form onSubmit={handleVerifyOtp} className="login-form">
            <div className="form-group">
              <label htmlFor="login-otp">Kode OTP</label>
              <input
                id="login-otp"
                type="text"
                className="form-control"
                placeholder="Masukkan 6 digit kode"
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                disabled={loading}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                pattern="[0-9]{6}"
                required
              />
            </div>

            <Button
              variant="primary"
              className="btn-full"
              type="submit"
              disabled={loading || otp.length !== 6}
            >
              {loading ? 'Memverifikasi...' : 'Verifikasi OTP'}
            </Button>

            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginTop: 16 }}>
              <button
                type="button"
                onClick={restartLogin}
                disabled={loading}
                style={{ background: 'none', border: 0, cursor: 'pointer' }}
              >
                Ubah email
              </button>

              <button
                type="button"
                onClick={handleResendOtp}
                disabled={loading}
                style={{ background: 'none', border: 0, cursor: 'pointer' }}
              >
                Kirim ulang OTP
              </button>
            </div>
          </form>
        )}

        {step === 'password' && (
          <form onSubmit={handleCompleteLogin} className="login-form">
            <div className="form-group">
              <label htmlFor="login-password">
                {passwordSetupRequired ? 'Kata sandi baru' : 'Kata sandi Noffice'}
              </label>

              <input
                id="login-password"
                type="password"
                className="form-control"
                placeholder="Masukkan kata sandi"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={loading}
                autoComplete={passwordSetupRequired ? 'new-password' : 'current-password'}
                maxLength={1024}
                required
              />
            </div>

            {passwordSetupRequired && (
              <div className="form-group">
                <label htmlFor="login-confirm-password">Konfirmasi kata sandi</label>

                <input
                  id="login-confirm-password"
                  type="password"
                  className="form-control"
                  placeholder="Ulangi kata sandi baru"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  disabled={loading}
                  autoComplete="new-password"
                  maxLength={1024}
                  required
                />
                <small>Minimal 8 karakter.</small>
              </div>
            )}

            <Button
              variant="primary"
              className="btn-full"
              type="submit"
              disabled={loading}
            >
              {loading
                ? 'Memproses...'
                : passwordSetupRequired
                  ? 'Buat Kata Sandi dan Masuk'
                  : 'Masuk'}
            </Button>

            <button
              type="button"
              onClick={restartLogin}
              disabled={loading}
              style={{ background: 'none', border: 0, cursor: 'pointer', marginTop: 16 }}
            >
              Mulai ulang verifikasi
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
