const COMMON_WEAK_PASSWORDS = new Set([
  'password', 'password1', 'password12', 'password123', 'password1234',
  '12345678', '123456789', '1234567890', '0123456789', '9876543210',
  'qwerty123', 'qwertyuiop', '1q2w3e4r5t', 'abcd1234', 'admin123',
  'admin1234', 'welcome123', 'letmein123', 'iloveyou12', 'monkey1234',
  'dragon1234', 'baseball12', 'football12', 'sunshine12', 'princess12',
  'trustno123', 'passw0rd12', 'p@ssword12', 'panam12345', 'panamdekho',
  'paanam1234', '1111111111', '0000000000', 'aaaaaaaaaa',
]);

export interface PasswordCheckResult {
  valid: boolean;
  error: string | null;
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
}

export function checkPasswordStrength(password: string, email?: string): PasswordCheckResult {
  if (!password) {
    return { valid: false, error: 'Password is required.', score: 0, label: 'Empty' };
  }
  if (password.length < 10) {
    return {
      valid: false,
      error: `Use at least 10 characters (${10 - password.length} more needed).`,
      score: 1,
      label: 'Too short',
    };
  }
  if (password.length > 128) {
    return { valid: false, error: 'Password must be 128 characters or fewer.', score: 1, label: 'Too long' };
  }

  const lower = password.toLowerCase();
  if (COMMON_WEAK_PASSWORDS.has(lower)) {
    return {
      valid: false,
      error: 'This password is too common. Please pick a unique password or passphrase.',
      score: 1,
      label: 'Too common',
    };
  }
  if (/^(.)\1+$/.test(password)) {
    return { valid: false, error: 'Password cannot be a single repeated character.', score: 1, label: 'Weak' };
  }
  if (
    '01234567890123456789'.includes(lower) ||
    '98765432109876543210'.includes(lower) ||
    'abcdefghijklmnopqrstuvwxyz'.includes(lower)
  ) {
    return { valid: false, error: 'Password cannot be a simple sequence.', score: 1, label: 'Weak' };
  }

  if (email) {
    const normEmail = email.trim().toLowerCase();
    const localPart = normEmail.split('@')[0] || '';
    if (normEmail && lower.includes(normEmail)) {
      return { valid: false, error: 'Password cannot contain your email address.', score: 1, label: 'Weak' };
    }
    if (localPart.length >= 4 && lower.includes(localPart)) {
      return { valid: false, error: 'Password cannot contain your email username.', score: 1, label: 'Weak' };
    }
  }

  let variety = 0;
  if (/[a-z]/.test(password)) variety++;
  if (/[A-Z]/.test(password)) variety++;
  if (/\d/.test(password)) variety++;
  if (/[^a-zA-Z0-9]/.test(password)) variety++;

  if (password.length >= 14 && variety >= 3) {
    return { valid: true, error: null, score: 4, label: 'Very strong' };
  }
  if (password.length >= 12 && variety >= 2) {
    return { valid: true, error: null, score: 3, label: 'Strong' };
  }
  return { valid: true, error: null, score: 2, label: 'Good' };
}

export function getConvexSiteUrl(): string {
  const explicitSite = import.meta.env.VITE_CONVEX_SITE_URL as string | undefined;
  if (explicitSite && explicitSite.trim()) {
    return explicitSite.replace(/\/+$/, '');
  }
  const convexUrl = (import.meta.env.VITE_CONVEX_URL as string | undefined) || '';
  if (convexUrl) {
    return convexUrl.replace(/\.convex\.cloud\/?$/, '.convex.site').replace(/\/+$/, '');
  }
  return '';
}
