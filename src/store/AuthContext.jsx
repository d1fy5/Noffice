import { createContext, useContext, useState, useEffect } from 'react';
import { AuthAPI } from '../services/api.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(() => {
    try {
      const saved = localStorage.getItem('noffice.auth');
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  useEffect(() => {
    if (user) {
      localStorage.setItem('noffice.auth', JSON.stringify(user));
    } else {
      localStorage.removeItem('noffice.auth');
    }
  }, [user]);

  // Verifikasi token ke server setiap aplikasi dibuka kembali.
  useEffect(() => {
    let active = true;
    const token = localStorage.getItem('noffice_auth_token');

    if (!token) {
      setUser(null);
      return () => { active = false; };
    }

    AuthAPI.getSession()
      .then((result) => {
        if (!active) return;

        if (result?.success && result.user) {
          setUser(result.user);
          return;
        }

        if (result?.httpStatus === 401) {
          localStorage.removeItem('noffice_auth_token');
          localStorage.removeItem('noffice.auth');
          setUser(null);
        } else {
          console.warn('Pemeriksaan sesi belum berhasil; sesi lokal dipertahankan.');
        }
      })
      .catch((error) => {
        console.warn('Tidak dapat memeriksa sesi:', error);
      });

    return () => { active = false; };
  }, []);

  const requestOtp = async (email) => {
    try {
      return await AuthAPI.requestOtp(email);
    } catch (error) {
      console.error('OTP request failed:', error);
      return {
        success: false,
        message: 'Gagal terhubung ke server.',
      };
    }
  };

  const verifyOtp = async (email, code) => {
    try {
      return await AuthAPI.verifyOtp(email, code);
    } catch (error) {
      console.error('OTP verification failed:', error);
      return {
        success: false,
        message: 'Gagal terhubung ke server.',
      };
    }
  };

  const login = async (challenge, password) => {
    try {
      const result = await AuthAPI.completeOtpLogin(challenge, password);

      if (result.success && result.user) {
        setUser(result.user);
        return { success: true };
      }

      return {
        success: false,
        message: result.message || 'Login gagal.',
      };
    } catch (error) {
      console.error('OTP login failed:', error);
      return {
        success: false,
        message: 'Gagal terhubung ke server.',
      };
    }
  };

  const logout = async () => {
    try {
      await AuthAPI.logout();
    } catch (error) {
      console.error('Server logout request failed:', error);
    } finally {
      setUser(null);
      localStorage.removeItem('noffice_auth_token');
      localStorage.removeItem('noffice.auth');
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        requestOtp,
        verifyOtp,
        login,
        logout,
        isAuthenticated: !!user,
        isAdmin: user?.role === 'admin',
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
