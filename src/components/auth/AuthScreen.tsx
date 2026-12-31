import React, { useState, useCallback } from 'react';
import { useAuthActions } from '@convex-dev/auth/react';
import { useAction } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import { BrandLogo } from '../layout/BrandLogo';
import { NeoButton } from '../ui/NeoButton';
import { NeoInput } from '../ui/NeoInput';
import { NeoModal } from '../ui/NeoModal';
import { TurnstileWidget } from './TurnstileWidget';
import { RecoveryKeyModal } from './RecoveryKeyModal';
import { LegalModals, LegalDocType } from '../legal/LegalModals';
import { checkPasswordStrength, getConvexSiteUrl } from '../../utils/passwordValidation';
import {
  Shield,
  Lock,
  CheckCircle2,
  Zap,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronUp,
  AlertTriangle,
  KeyRound,
  ArrowLeft,
  FileSpreadsheet,
  TrendingUp,
  Wallet,
  Smartphone,
  ShieldCheck,
  HelpCircle,
  UserPlus,
  Mail,
  Copy,
  Check,
  ExternalLink,
} from 'lucide-react';
import { toast } from 'sonner';
import { formatUserError } from '../../utils/errorUtils';

interface AuthScreenProps {}

type AuthFlowMode = 'signIn' | 'signUp' | 'reset';

const FAQ_ITEMS = [
  {
    q: 'Do you ever ask for my Zerodha, Groww, or bank password?',
    a: 'Never. We only use Google Sign-In or your Panam Dekho email login to identify your account. PDF and Excel statements are parsed locally in your browser—we never see your demat, broker, or bank credentials.',
  },
  {
    q: 'What if I sign up with email and forget my password?',
    a: 'Right after email sign-up, you receive a downloadable Backup Recovery Key (PAANAM-XXXX-...). Keep it safe—you can use it anytime under "Forgot password?" to reset your password, and a fresh key is rotated automatically.',
  },
  {
    q: 'How does the 4 & 6-digit PIN lock work?',
    a: 'In Settings, you can enable either a 4-digit or 6-digit security PIN and choose when it locks (immediately on tab switch, 1 min, 5 mins, or 15 mins). After 5 wrong attempts, it locks out automatically.',
  },
  {
    q: 'Can I switch between Google Sign-In and Email?',
    a: 'If you sign in with Google using the same verified email as an existing account, Panam Dekho links it safely so your portfolio stays in one place.',
  },
  {
    q: 'Where do live stock prices and mutual fund NAVs come from?',
    a: 'Mutual fund NAVs are fetched daily from official AMFI India feeds, and stock/ETF/index quotes are synced live across NSE, BSE, US, and global markets (with automatic FX conversion) without sharing your personal identity.',
  },
  {
    q: 'Can I undo an imported statement if something looks wrong?',
    a: 'Yes. Every statement import creates a tracked batch, so you can review every row before saving and roll back an entire import batch in one click.',
  },
];

export const AuthScreen: React.FC<AuthScreenProps> = () => {
  const { signIn } = useAuthActions();
  const recoverPasswordWithKey = useAction(api.authSecurity.recoverPasswordWithKey);

  const [showEmailForm, setShowEmailForm] = useState(false);
  const [authMode, setAuthMode] = useState<AuthFlowMode>('signIn');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileResetSignal, setTurnstileResetSignal] = useState(0);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [loading, setLoading] = useState(false);
  const [rotatedRecoveryKey, setRotatedRecoveryKey] = useState<string | null>(null);
  const [openFaqIdx, setOpenFaqIdx] = useState<number | null>(0);
  const [legalDoc, setLegalDoc] = useState<LegalDocType>(null);
  const [showNewUserModal, setShowNewUserModal] = useState(false);
  const [supportCopied, setSupportCopied] = useState(false);
  const supportEmail = (import.meta.env.VITE_SUPPORT_EMAIL as string | undefined)?.trim() || '';

  const hasTurnstileConfigured = Boolean((import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined)?.trim());
  const passwordStrength = checkPasswordStrength(password, email);

  const handleTurnstileVerify = useCallback((token: string) => {
    setTurnstileToken(token);
  }, []);

  const handleTurnstileExpire = useCallback(() => {
    setTurnstileToken('');
  }, []);

  const resetTurnstile = () => {
    setTurnstileToken('');
    setTurnstileResetSignal((n) => n + 1);
  };

  const requestAuthGateToken = async (flow: AuthFlowMode): Promise<string> => {
    if (hasTurnstileConfigured && !turnstileToken) {
      throw new Error('Please complete the human verification check first.');
    }

    const siteUrl = getConvexSiteUrl();
    if (!siteUrl) {
      throw new Error('Authentication endpoint is not configured.');
    }

    const res = await fetch(`${siteUrl}/api/auth/gate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        flow,
        turnstileToken: turnstileToken || undefined,
      }),
    });

    const data = (await res.json().catch(() => ({}))) as { gateToken?: string; error?: string };
    if (!res.ok || !data.gateToken) {
      resetTurnstile();
      throw new Error(data.error || 'Security check failed. Please try again.');
    }

    return data.gateToken;
  };

  const handleGoogleSignIn = async () => {
    try {
      setLoading(true);
      setError('');
      await signIn('google');
    } catch (err: any) {
      console.error('Google Sign In Error:', err);
      setError(formatUserError(err, 'Google Sign-In failed. Please check your connection.'));
      setLoading(false);
    }
  };

  const handleEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSuccessMsg('');

    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !normalizedEmail.includes('@')) {
      setError('Please enter a valid email address.');
      return;
    }

    if ((authMode === 'signUp' || authMode === 'reset') && !passwordStrength.valid) {
      setError(passwordStrength.error || 'Please choose a stronger password.');
      return;
    }

    try {
      setLoading(true);
      const gateToken = await requestAuthGateToken(authMode);

      if (authMode === 'reset') {
        if (!recoveryKeyInput.trim()) {
          throw new Error('Please enter your backup recovery key.');
        }
        const res = await recoverPasswordWithKey({
          email: normalizedEmail,
          recoveryKey: recoveryKeyInput.trim(),
          newPassword: password,
          gateToken,
        });
        resetTurnstile();
        setPassword('');
        setRecoveryKeyInput('');
        if (res?.newRecoveryKey) {
          setRotatedRecoveryKey(res.newRecoveryKey);
        }
        setSuccessMsg('Password reset! Your old recovery key has been rotated. You can now sign in.');
        setAuthMode('signIn');
        setLoading(false);
        return;
      }

      if (authMode === 'signUp') {
        try {
          sessionStorage.setItem('panam_pending_recovery_prompt', '1');
        } catch { }
      }

      await signIn('password', {
        email: normalizedEmail,
        password,
        name: authMode === 'signUp' ? name.trim() : undefined,
        flow: authMode,
        gateToken,
      });
    } catch (err: any) {
      if (authMode === 'signUp') {
        try {
          sessionStorage.removeItem('panam_pending_recovery_prompt');
        } catch { }
      }
      resetTurnstile();
      const rawErr = String((err as { data?: unknown })?.data ?? (err as { message?: unknown })?.message ?? err ?? '');
      if (authMode === 'signIn' && rawErr.includes('NEW_USER_ACCOUNT_NOT_FOUND')) {
        setShowNewUserModal(true);
        setLoading(false);
        return;
      }
      setError(formatUserError(err, 'Authentication failed. Please check your credentials.'));
      setLoading(false);
    }
  };

  const switchMode = (mode: AuthFlowMode) => {
    setAuthMode(mode);
    setError('');
    setSuccessMsg('');
    setPassword('');
    resetTurnstile();
  };

  const strengthColors = ['bg-neutral-200', 'bg-[#FF4343]', 'bg-[#FFE600]', 'bg-[#00F0FF]', 'bg-[#05DF72]'];

  return (
    <div className="min-h-screen bg-[#FFFDF5] flex flex-col justify-between p-4 sm:p-8 relative overflow-hidden">
      <div className="absolute inset-0 neo-pattern-dots opacity-40 pointer-events-none" />

      {/* Top Banner */}
      <header className="w-full max-w-6xl mx-auto bg-[#121212] text-white py-2.5 px-4 border-2 border-[#121212] shadow-neo-sm flex items-center justify-between gap-4 z-10">
        <div className="flex items-center gap-2 text-[10px] sm:text-xs font-mono font-bold tracking-wider sm:tracking-widest text-[#FFE600] uppercase min-w-0">
          <Zap size={14} className="fill-[#FFE600] shrink-0" />
          <span className="truncate">PanamDekho · SEE YOUR MONEY · CONTROL YOUR SPENDING</span>
        </div>
        <nav className="hidden md:flex items-center gap-5 text-[11px] font-mono uppercase tracking-wider text-neutral-300 shrink-0">
          <a href="#features" className="hover:text-[#FFE600] transition-colors">Features</a>
          <a href="#pin-security" className="hover:text-[#05DF72] transition-colors">4 &amp; 6-Digit PIN</a>
          <a href="#brokers" className="hover:text-[#00F0FF] transition-colors">Brokers</a>
          <a href="#faq" className="hover:text-[#FFE600] transition-colors">FAQ</a>
          <a href="#support" className="hover:text-[#00F0FF] transition-colors">Support</a>
          <span className="text-[#05DF72] font-black">PRIVATE &amp; ENCRYPTED</span>
        </nav>
      </header>

      {/* Center Auth Container */}
      <div className="py-8 sm:py-12 flex flex-col lg:flex-row items-start lg:items-center justify-center gap-10 max-w-6xl mx-auto w-full z-10">

        {/* Left Hero Pitch */}
        <div className="flex flex-col gap-5 sm:gap-6 w-full lg:flex-1 min-w-0">
          <BrandLogo size="lg" />

          <h1 className="text-3xl min-[380px]:text-4xl sm:text-5xl font-black uppercase tracking-tight text-[#121212] leading-[1.06]">
            SEE YOUR <span className="bg-[#FFE600] px-2 border-2 border-[#121212] shadow-neo-sm inline-block">MONEY.</span><br />
            CONTROL YOUR <span className="bg-[#05DF72] px-2 border-2 border-[#121212] shadow-neo-sm inline-block mt-1">SPENDING.</span>
          </h1>

          <p className="text-sm sm:text-base font-semibold text-neutral-800 leading-relaxed max-w-xl">
            All-in-one personal finance &amp; global wealth engine — track Indian &amp; global stocks, ETFs, mutual funds, wallets, and recurring budgets behind a tactile <strong className="font-black underline decoration-2 decoration-[#FF4D8D]">4 &amp; 6-digit PIN security lock</strong>.
          </p>

          <div id="features" className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <div id="pin-security" className="p-3.5 bg-white border-2 border-[#121212] shadow-neo-sm flex items-start gap-3">
              <div className="w-8 h-8 bg-[#FF4D8D] text-white border-2 border-[#121212] flex items-center justify-center shrink-0">
                <Lock size={16} strokeWidth={2.5} />
              </div>
              <div className="text-xs font-bold leading-snug">
                <span className="text-[#121212] font-black uppercase block mb-0.5">4 &amp; 6-Digit PIN Lock</span>
                Choose 4 or 6 digits with instant tab-switch lock &amp; 5-attempt lockout.
              </div>
            </div>

            <div className="p-3.5 bg-white border-2 border-[#121212] shadow-neo-sm flex items-start gap-3">
              <div className="w-8 h-8 bg-[#05DF72] text-[#121212] border-2 border-[#121212] flex items-center justify-center shrink-0">
                <FileSpreadsheet size={16} strokeWidth={2.5} />
              </div>
              <div className="text-xs font-bold leading-snug">
                <span className="text-[#121212] font-black uppercase block mb-0.5">1-Click Statement Import</span>
                Parse CAMS, KFintech, Zerodha &amp; Groww PDFs/Excel with batch undo.
              </div>
            </div>

            <div className="p-3.5 bg-white border-2 border-[#121212] shadow-neo-sm flex items-start gap-3">
              <div className="w-8 h-8 bg-[#00F0FF] text-[#121212] border-2 border-[#121212] flex items-center justify-center shrink-0">
                <TrendingUp size={16} strokeWidth={2.5} />
              </div>
              <div className="text-xs font-bold leading-snug">
                <span className="text-[#121212] font-black uppercase block mb-0.5">Live Global &amp; Indian Markets</span>
                Real-time quotes for NSE, BSE, US &amp; global stocks/ETFs, plus daily AMFI NAVs.
              </div>
            </div>

            <div className="p-3.5 bg-white border-2 border-[#121212] shadow-neo-sm flex items-start gap-3">
              <div className="w-8 h-8 bg-[#FFE600] text-[#121212] border-2 border-[#121212] flex items-center justify-center shrink-0">
                <Wallet size={16} strokeWidth={2.5} />
              </div>
              <div className="text-xs font-bold leading-snug">
                <span className="text-[#121212] font-black uppercase block mb-0.5">Smart Wallets &amp; Budgets</span>
                Multi-account tracking with reloadable calendar-aware budget pools.
              </div>
            </div>
          </div>
        </div>

        {/* Right Auth Card */}
        <div className="w-full max-w-md bg-white border-[3px] border-[#121212] shadow-neo-xl p-6 sm:p-8 flex flex-col">
          <div className="flex items-center justify-between border-b-2 border-[#121212] pb-3 mb-5">
            <span className="text-xs font-black uppercase tracking-widest text-[#121212] flex items-center gap-1.5">
              <Shield size={16} className="text-[#05DF72]" />
              Secure Account Access
            </span>
            <span className="text-[10px] font-mono font-bold bg-[#FFE600] px-2 py-0.5 border border-[#121212]">
              ENCRYPTED
            </span>
          </div>

          {/* Highlighted Default: 1-Click Google Sign In */}
          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={loading}
            className="w-full py-3.5 px-4 bg-[#FFE600] hover:bg-[#FFD900] text-[#121212] font-black text-sm uppercase tracking-wider border-[3px] border-[#121212] shadow-neo flex items-center justify-center gap-3 transition-all hover:translate-x-[-1px] hover:translate-y-[-1px] hover:shadow-neo-lg active:translate-x-[2px] active:translate-y-[2px] active:shadow-none cursor-pointer"
          >
            <svg className="w-5 h-5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
              />
              <path
                fill="#34A853"
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
              />
              <path
                fill="#FBBC05"
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
              />
              <path
                fill="#EA4335"
                d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
              />
            </svg>
            <span>Continue with Google</span>
          </button>

          {/* Short Privacy Note */}
          <p className="text-[11px] font-bold text-neutral-600 text-center mt-2.5 leading-snug">
            We only use your Google account to sign you in. We never see your demat or broker login.{' '}
            <button
              type="button"
              onClick={() => setLegalDoc('privacy')}
              className="underline font-black text-[#121212] hover:text-[#0066FF] cursor-pointer"
            >
              Privacy Policy
            </button>
          </p>

          {/* Continue without Google Toggle */}
          <button
            type="button"
            onClick={() => {
              setShowEmailForm((prev) => !prev);
              setError('');
            }}
            className="mt-4 pt-3 border-t-2 border-neutral-200 w-full flex items-center justify-center gap-1.5 text-xs font-black uppercase tracking-wider text-neutral-700 hover:text-[#121212] cursor-pointer"
          >
            <span>Continue without Google</span>
            {showEmailForm ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>

          {showEmailForm && (
            <div className="mt-4 pt-4 border-t-2 border-[#121212] animate-in fade-in duration-150">
              {authMode === 'reset' && (
                <button
                  type="button"
                  onClick={() => switchMode('signIn')}
                  className="mb-3 flex items-center gap-1 text-xs font-black uppercase text-[#121212] hover:text-[#0066FF] cursor-pointer"
                >
                  <ArrowLeft size={14} />
                  <span>Back to Sign In</span>
                </button>
              )}

              {authMode === 'signUp' && (
                <div className="mb-3 p-2.5 bg-[#FFE600]/40 border-2 border-[#121212] flex items-start gap-2">
                  <AlertTriangle size={15} className="text-[#121212] shrink-0 mt-0.5" strokeWidth={2.5} />
                  <p className="text-[11px] font-bold text-[#121212] leading-snug">
                    After signing up, you&apos;ll get a downloadable <strong>Backup Recovery Key</strong>. If you use a made-up email and lose that key, your data cannot be recovered.
                  </p>
                </div>
              )}

              <form onSubmit={handleEmailSubmit} className="flex flex-col gap-3">
                {authMode === 'signUp' && (
                  <NeoInput
                    label="Full Name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Your Name"
                    autoComplete="name"
                    required
                  />
                )}

                <NeoInput
                  label="Email Address"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  autoComplete="email"
                  required
                />

                {authMode === 'reset' && (
                  <NeoInput
                    label="Backup Recovery Key"
                    value={recoveryKeyInput}
                    onChange={(e) => setRecoveryKeyInput(e.target.value)}
                    placeholder="PAANAM-XXXX-XXXX-XXXX-XXXX"
                    autoComplete="off"
                    required
                  />
                )}

                <div className="relative">
                  <NeoInput
                    label={authMode === 'reset' ? 'New Password' : 'Password'}
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={authMode === 'signIn' ? '••••••••' : 'Min 10 characters'}
                    autoComplete={authMode === 'signIn' ? 'current-password' : 'new-password'}
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((s) => !s)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-3 top-[34px] text-neutral-600 hover:text-[#121212] cursor-pointer"
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>

                {(authMode === 'signUp' || authMode === 'reset') && password.length > 0 && (
                  <div className="flex flex-col gap-1">
                    <div className="grid grid-cols-4 gap-1 h-1.5">
                      {[1, 2, 3, 4].map((step) => (
                        <div
                          key={step}
                          className={`border border-[#121212] ${
                            passwordStrength.score >= step ? strengthColors[passwordStrength.score] : 'bg-neutral-100'
                          }`}
                        />
                      ))}
                    </div>
                    <span
                      className={`text-[11px] font-bold ${
                        passwordStrength.valid ? 'text-[#059669]' : 'text-[#FF4343]'
                      }`}
                    >
                      {passwordStrength.error ? passwordStrength.error : `Strength: ${passwordStrength.label}`}
                    </span>
                  </div>
                )}

                <TurnstileWidget
                  onVerify={handleTurnstileVerify}
                  onExpire={handleTurnstileExpire}
                  resetSignal={turnstileResetSignal}
                />

                {successMsg && (
                  <div className="bg-[#05DF72] text-[#121212] text-xs font-bold p-2.5 border-2 border-[#121212] shadow-neo-sm">
                    {successMsg}
                  </div>
                )}

                {error && (
                  <div className="bg-[#FF4343] text-white text-xs font-bold p-2.5 border-2 border-[#121212] shadow-neo-sm">
                    {error}
                  </div>
                )}

                <NeoButton
                  type="submit"
                  variant="secondary"
                  size="md"
                  isFullWidth
                  disabled={loading}
                  className="mt-1"
                >
                  {loading
                    ? 'Verifying...'
                    : authMode === 'signIn'
                      ? 'Sign In with Email'
                      : authMode === 'signUp'
                        ? 'Create Email Account'
                        : 'Reset Password with Key'}
                </NeoButton>
              </form>

              {authMode !== 'reset' && (
                <div className="flex items-center justify-between text-xs font-bold mt-4 pt-3 border-t border-neutral-200 gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => switchMode('reset')}
                    className="font-bold text-neutral-600 hover:text-[#121212] flex items-center gap-1 underline cursor-pointer"
                  >
                    <KeyRound size={12} />
                    <span>Forgot password?</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => switchMode(authMode === 'signIn' ? 'signUp' : 'signIn')}
                    className="font-black text-[#121212] hover:text-[#0066FF] underline cursor-pointer"
                  >
                    {authMode === 'signIn' ? 'Create account' : 'Already registered? Sign In'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Engaging Product & Security Strip (finboom-style clarity, Neo-Brutalist craft) */}
      <section id="brokers" className="max-w-6xl mx-auto w-full flex flex-col gap-5 pb-6 z-10">
        {/* Supported Brokers & Formats */}
        <div className="bg-white border-2 border-[#121212] shadow-neo-sm px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <span className="text-[11px] font-black uppercase tracking-wider text-[#121212]">
            Works With Statements From
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {['Zerodha', 'Groww', 'CAMS', 'KFintech', 'Angel One', 'Upstox', 'ICICI Direct', 'HDFC Sec'].map((broker) => (
              <span
                key={broker}
                className="px-2.5 py-0.5 bg-[#FFFDF5] border border-[#121212] text-[11px] font-mono font-bold text-[#121212]"
              >
                {broker}
              </span>
            ))}
          </div>
        </div>

        {/* 3-Column Capability Band */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="bg-white border-2 border-[#121212] shadow-neo-sm p-4 flex items-start gap-3">
            <div className="w-9 h-9 bg-[#FFE600] border-2 border-[#121212] flex items-center justify-center shrink-0">
              <CheckCircle2 size={18} strokeWidth={2.5} />
            </div>
            <div>
              <h2 className="text-xs font-black uppercase text-[#121212]">Zero Broker Passwords</h2>
              <p className="text-xs font-semibold text-neutral-700 mt-1 leading-snug">
                Import PDF or Excel statements locally in your browser—we never ask for demat or bank logins.
              </p>
            </div>
          </div>

          <div className="bg-white border-2 border-[#121212] shadow-neo-sm p-4 flex items-start gap-3">
            <div className="w-9 h-9 bg-[#05DF72] border-2 border-[#121212] flex items-center justify-center shrink-0">
              <Smartphone size={18} strokeWidth={2.5} />
            </div>
            <div>
              <h2 className="text-xs font-black uppercase text-[#121212]">4 &amp; 6-Digit PIN Anywhere</h2>
              <p className="text-xs font-semibold text-neutral-700 mt-1 leading-snug">
                Switch between 4-digit speed or 6-digit security anytime in Settings, with auto-lock on idle or background.
              </p>
            </div>
          </div>

          <div className="bg-white border-2 border-[#121212] shadow-neo-sm p-4 flex items-start gap-3">
            <div className="w-9 h-9 bg-[#00F0FF] border-2 border-[#121212] flex items-center justify-center shrink-0">
              <ShieldCheck size={18} strokeWidth={2.5} />
            </div>
            <div>
              <h2 className="text-xs font-black uppercase text-[#121212]">Recovery Key + Bot Guard</h2>
              <p className="text-xs font-semibold text-neutral-700 mt-1 leading-snug">
                Downloadable backup recovery key for email accounts, protected by Cloudflare Turnstile &amp; IP rate limits.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* FAQ Section */}
      <section id="faq" className="max-w-6xl mx-auto w-full flex flex-col gap-3 pb-8 z-10">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 bg-[#FFE600] border-2 border-[#121212] flex items-center justify-center">
            <HelpCircle size={15} strokeWidth={2.5} />
          </div>
          <h2 className="text-sm sm:text-base font-black uppercase tracking-wider text-[#121212]">
            Frequently Asked Questions
          </h2>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {FAQ_ITEMS.map((item, idx) => {
            const isOpen = openFaqIdx === idx;
            return (
              <div key={item.q} className="bg-white border-2 border-[#121212] shadow-neo-sm">
                <button
                  type="button"
                  onClick={() => setOpenFaqIdx(isOpen ? null : idx)}
                  aria-expanded={isOpen}
                  className="w-full px-4 py-3 text-left flex items-center justify-between gap-3 font-black text-xs sm:text-sm text-[#121212] hover:bg-[#FFFDF5] cursor-pointer"
                >
                  <span>{item.q}</span>
                  {isOpen ? <ChevronUp size={16} className="shrink-0" /> : <ChevronDown size={16} className="shrink-0" />}
                </button>
                {isOpen && (
                  <div className="px-4 pb-3.5 pt-1 border-t border-neutral-200 text-xs font-semibold text-neutral-700 leading-relaxed">
                    {item.a}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Mail Support Section */}
      <section id="support" className="max-w-6xl mx-auto w-full flex flex-col gap-3 pb-8 z-10">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 bg-[#00F0FF] border-2 border-[#121212] flex items-center justify-center">
            <Mail size={15} strokeWidth={2.5} />
          </div>
          <h2 className="text-sm sm:text-base font-black uppercase tracking-wider text-[#121212]">
            Contact Support
          </h2>
        </div>

        <div className="bg-white border-2 border-[#121212] shadow-neo-sm p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="p-3 bg-[#FFFDF5] border-2 border-[#121212] flex items-start gap-2.5 flex-1 min-w-0">
            <Mail size={18} className="text-[#0066FF] shrink-0 mt-0.5" strokeWidth={2.5} />
            <div className="flex flex-col gap-1 min-w-0">
              <span className="text-xs font-black uppercase tracking-wide text-[#121212]">
                Support Email
              </span>
              {supportEmail ? (
                <a
                  href={`mailto:${supportEmail}?subject=${encodeURIComponent('Panam Dekho Support')}`}
                  className="text-xs sm:text-sm font-bold text-[#121212] hover:text-[#0066FF] underline break-all select-all"
                >
                  {supportEmail}
                </a>
              ) : (
                <span className="text-xs font-bold text-neutral-600">
                  Support email is not configured in this environment.
                </span>
              )}
            </div>
          </div>

          {supportEmail && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <NeoButton
                type="button"
                variant="primary"
                size="sm"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(supportEmail);
                    setSupportCopied(true);
                    toast.success('Support email copied to clipboard');
                    setTimeout(() => setSupportCopied(false), 2000);
                  } catch {
                    toast.error('Could not copy email. Please select and copy it manually.');
                  }
                }}
                className="flex items-center gap-1.5"
              >
                {supportCopied ? <Check size={14} /> : <Copy size={14} />}
                <span>{supportCopied ? 'Copied' : 'Copy Email'}</span>
              </NeoButton>

              <a
                href={`https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(supportEmail)}&su=${encodeURIComponent('Panam Dekho Support')}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-black uppercase border-2 border-[#121212] bg-white text-[#121212] hover:bg-neutral-100 shadow-neo-sm transition-colors"
              >
                <ExternalLink size={14} />
                <span>Open in Gmail</span>
              </a>
            </div>
          )}
        </div>
      </section>

      {/* Footer */}
      <footer className="max-w-6xl mx-auto w-full border-t-2 border-[#121212] pt-4 pb-3 flex flex-col sm:flex-row items-center justify-between gap-3 text-center text-xs font-bold text-neutral-600 z-10">
        <span>PAANAM DEKHO © {new Date().getFullYear()} · Personal Finance &amp; Portfolio Tracker</span>
        <div className="flex flex-wrap items-center justify-center gap-4">
          <button
            type="button"
            onClick={() => setLegalDoc('privacy')}
            className="font-black text-[#121212] hover:text-[#0066FF] underline cursor-pointer"
          >
            Privacy Policy
          </button>
          <button
            type="button"
            onClick={() => setLegalDoc('terms')}
            className="font-black text-[#121212] hover:text-[#0066FF] underline cursor-pointer"
          >
            Terms of Service
          </button>
          <a
            href="#support"
            className="font-black text-[#121212] hover:text-[#0066FF] underline"
          >
            Contact Support
          </a>
          <a href="https://sellwithboost.com" target="_blank" rel="noopener noreferrer">
            <img
              src="https://sellwithboost.com/badge/listing.svg"
              alt="Listed on Sell With boost"
              style={{ height: '36px', width: 'auto' }}
              onError={(e) => {
                (e.currentTarget as HTMLImageElement).style.display = 'none';
              }}
            />
          </a>
        </div>
      </footer>

      <LegalModals activeDoc={legalDoc} onClose={() => setLegalDoc(null)} />

      <NeoModal
        isOpen={showNewUserModal}
        onClose={() => setShowNewUserModal(false)}
        maxWidth="sm"
        title={
          <>
            <UserPlus size={18} strokeWidth={2.5} />
            <span>New User! Create a New Account</span>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div className="p-3 bg-[#FFFDF5] border-2 border-[#121212] shadow-neo-sm">
            <span className="text-[10px] font-black uppercase tracking-wider text-neutral-600 block mb-1">
              Email Entered
            </span>
            <p className="text-sm font-black text-[#121212] break-all">
              {email.trim().toLowerCase()}
            </p>
          </div>

          <p className="text-xs sm:text-sm font-bold text-[#121212] leading-relaxed">
            No Panam Dekho account exists for this email yet. Click{' '}
            <strong className="font-black">Create Account</strong> to set up your new account with this email pre-filled.
          </p>

          <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
            <NeoButton
              type="button"
              variant="secondary"
              size="md"
              isFullWidth
              onClick={() => {
                setShowNewUserModal(false);
                switchMode('signUp');
              }}
            >
              Create Account
            </NeoButton>
            <NeoButton
              type="button"
              variant="outline"
              size="md"
              isFullWidth
              onClick={() => setShowNewUserModal(false)}
            >
              Try Different Email
            </NeoButton>
          </div>
        </div>
      </NeoModal>

      {rotatedRecoveryKey && (
        <RecoveryKeyModal
          isOpen={Boolean(rotatedRecoveryKey)}
          recoveryKey={rotatedRecoveryKey}
          userEmail={email.trim().toLowerCase()}
          title="NEW BACKUP RECOVERY KEY"
          onClose={() => setRotatedRecoveryKey(null)}
        />
      )}
    </div>
  );
};
