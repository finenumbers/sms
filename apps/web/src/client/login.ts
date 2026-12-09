import '../styles/finenumbers.css';
import '@knadh/oat/oat.min.js';
import { apiRequest, ApiError } from '../lib/api';

const form = document.getElementById('login-form') as HTMLFormElement | null;
const emailInput = document.getElementById('email') as HTMLInputElement | null;
const passwordInput = document.getElementById('password') as HTMLInputElement | null;
const submitBtn = document.getElementById('login-submit') as HTMLButtonElement | null;
const errorBox = document.getElementById('login-error') as HTMLElement | null;

function showError(msg: string | null): void {
  if (!errorBox) return;
  if (!msg) {
    errorBox.hidden = true;
    errorBox.textContent = '';
  } else {
    errorBox.hidden = false;
    errorBox.textContent = msg;
  }
}

// If already signed in, redirect straight to portal
apiRequest('/api/auth/me', { redirectOn401: false })
  .then(() => {
    window.location.href = '/';
  })
  .catch(() => {
    // Not signed in, stay on login page
  });

form?.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError(null);

  const email = emailInput?.value.trim() ?? '';
  const password = passwordInput?.value ?? '';

  if (!email || !password) {
    showError('Введите email и пароль');
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Вход…';
  }

  try {
    await apiRequest('/api/auth/login', {
      method: 'POST',
      body: { email, password },
      redirectOn401: false,
    });
    window.location.href = '/';
  } catch (err) {
    const msg = err instanceof ApiError ? err.message : 'Не удалось выполнить вход';
    showError(msg);
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Войти';
    }
  }
});
