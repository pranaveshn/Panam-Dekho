import React from 'react';
import { NeoModal } from '../ui/NeoModal';
import { NeoButton } from '../ui/NeoButton';
import { ShieldCheck, FileText } from 'lucide-react';

export type LegalDocType = 'privacy' | 'terms' | null;

interface LegalModalsProps {
  activeDoc: LegalDocType;
  onClose: () => void;
}

export const LegalModals: React.FC<LegalModalsProps> = ({ activeDoc, onClose }) => {
  if (!activeDoc) return null;

  const isPrivacy = activeDoc === 'privacy';

  return (
    <NeoModal
      isOpen={Boolean(activeDoc)}
      onClose={onClose}
      title={isPrivacy ? 'PRIVACY POLICY' : 'TERMS OF SERVICE'}
      maxWidth="lg"
    >
      <div className="flex flex-col gap-4 max-h-[70vh] overflow-y-auto pr-1 text-xs sm:text-sm text-[#121212] leading-relaxed">
        <div className="p-3 bg-[#FFFDF5] border-2 border-[#121212] flex items-center gap-2.5">
          {isPrivacy ? (
            <ShieldCheck size={18} className="text-[#05DF72] shrink-0" strokeWidth={2.5} />
          ) : (
            <FileText size={18} className="text-[#0066FF] shrink-0" strokeWidth={2.5} />
          )}
          <span className="text-xs font-black uppercase tracking-wide">
            {isPrivacy
              ? 'Effective Date: December 2026 · Panam Dekho'
              : 'Effective Date: December 2026 · Panam Dekho Usage Terms'}
          </span>
        </div>

        {isPrivacy ? (
          <>
            <section className="flex flex-col gap-1.5">
              <h3 className="font-black uppercase text-xs tracking-wider">1. Information We Collect</h3>
              <p className="font-medium text-neutral-800">
                When you sign in with Google, we only receive your basic profile (name, email address, and profile photo) to identify your account. When you sign up with email, we store your name, normalized email address, a salted Scrypt password hash, and a salted SHA-256 hash of your backup recovery key.
              </p>
            </section>

            <section className="flex flex-col gap-1.5">
              <h3 className="font-black uppercase text-xs tracking-wider">2. Broker, Demat &amp; Bank Credentials</h3>
              <p className="font-medium text-neutral-800">
                <strong>We never ask for, collect, or store your demat, broker, UPI, or bank login credentials.</strong> PDF, Excel, and Word statement files you import are parsed locally inside your browser; only the extracted holdings you confirm are saved to your isolated portfolio.
              </p>
            </section>

            <section className="flex flex-col gap-1.5">
              <h3 className="font-black uppercase text-xs tracking-wider">3. Security &amp; Abuse Protection</h3>
              <p className="font-medium text-neutral-800">
                All transactions, wallets, budgets, investments, and optional 4 or 6-digit PIN hashes are scoped strictly to your authenticated user ID in Convex Cloud. To prevent automated spam and brute-force attacks, authentication requests use Cloudflare Turnstile verification and one-way salted IP hashes for hourly rate limiting (raw IP addresses are never stored).
              </p>
            </section>

            <section className="flex flex-col gap-1.5">
              <h3 className="font-black uppercase text-xs tracking-wider">4. Data Sharing &amp; Third-Party Services</h3>
              <p className="font-medium text-neutral-800">
                We do not sell, rent, or share your personal financial data with advertisers or third parties. Market price lookups fetch public quotes and official AMFI NAVs by ticker/scheme code without transmitting your personal identity or holdings quantities.
              </p>
            </section>

            <section className="flex flex-col gap-1.5">
              <h3 className="font-black uppercase text-xs tracking-wider">5. Your Control &amp; Contact</h3>
              <p className="font-medium text-neutral-800">
                You can edit or delete any wallet, transaction, budget, or imported investment batch at any time (including 1-click batch undo). For privacy or account deletion requests, contact{' '}
                <a href="mailto:supportteampanampaaru@gmail.com" className="font-black underline">
                  supportteampanampaaru@gmail.com
                </a>.
              </p>
            </section>
          </>
        ) : (
          <>
            <section className="flex flex-col gap-1.5">
              <h3 className="font-black uppercase text-xs tracking-wider">1. Personal Finance Tracking Only</h3>
              <p className="font-medium text-neutral-800">
                Panam Dekho is a personal expense, budget, and portfolio tracking tool. Nothing in the application constitutes financial, tax, legal, or investment advice. Always verify holdings, tax lots, and market values with your official broker or RTA statements.
              </p>
            </section>

            <section className="flex flex-col gap-1.5">
              <h3 className="font-black uppercase text-xs tracking-wider">2. Account Security &amp; Recovery Key</h3>
              <p className="font-medium text-neutral-800">
                You are responsible for safeguarding your login credentials, 4 or 6-digit PIN, and downloadable Backup Recovery Key. If you register with an unverified email address and lose both your password and recovery key, your account cannot be recovered.
              </p>
            </section>

            <section className="flex flex-col gap-1.5">
              <h3 className="font-black uppercase text-xs tracking-wider">3. Acceptable Use</h3>
              <p className="font-medium text-neutral-800">
                Automated scraping, bot account creation, rate-limit circumvention, or attempts to access another user&apos;s data are prohibited and may result in immediate rate limiting or account termination.
              </p>
            </section>

            <section className="flex flex-col gap-1.5">
              <h3 className="font-black uppercase text-xs tracking-wider">4. Market Data Availability</h3>
              <p className="font-medium text-neutral-800">
                Live equity quotes and AMFI mutual fund NAVs are sourced from public feeds on a best-effort basis and may be delayed or unavailable outside market hours.
              </p>
            </section>
          </>
        )}

        <div className="pt-2 border-t-2 border-[#121212] flex justify-end">
          <NeoButton type="button" variant="primary" size="sm" onClick={onClose}>
            Close
          </NeoButton>
        </div>
      </div>
    </NeoModal>
  );
};
