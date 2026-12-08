import React, { useState } from 'react';
import { NeoModal } from '../ui/NeoModal';
import { NeoButton } from '../ui/NeoButton';
import { Copy, Download, Check, AlertTriangle, KeyRound } from 'lucide-react';

interface RecoveryKeyModalProps {
  isOpen: boolean;
  recoveryKey: string;
  userEmail?: string;
  onClose: () => void;
  title?: string;
}

export const RecoveryKeyModal: React.FC<RecoveryKeyModalProps> = ({
  isOpen,
  recoveryKey,
  userEmail,
  onClose,
  title = 'SAVE YOUR BACKUP RECOVERY KEY',
}) => {
  const [copied, setCopied] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { }
  };

  const handleDownload = () => {
    const content = [
      'PANAM DEKHO - ACCOUNT RECOVERY KEY',
      '===================================',
      userEmail ? `Account Email: ${userEmail}` : '',
      `Recovery Key:  ${recoveryKey}`,
      `Generated At:  ${new Date().toISOString()}`,
      '',
      'KEEP THIS FILE SAFE AND PRIVATE.',
      'If you forget your password, you will need this key to reset it.',
      'Once used, a new recovery key will be generated automatically.',
    ]
      .filter(Boolean)
      .join('\n');

    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'panam-dekho-recovery-key.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setDownloaded(true);
  };

  return (
    <NeoModal isOpen={isOpen} onClose={confirmed ? onClose : () => {}} title={title} maxWidth="md">
      <div className="flex flex-col gap-4">
        <div className="p-3 bg-[#FFE600] border-2 border-[#121212] flex items-start gap-2.5">
          <AlertTriangle size={18} className="text-[#121212] shrink-0 mt-0.5" strokeWidth={2.5} />
          <p className="text-xs font-bold text-[#121212] leading-snug">
            We do not send password-reset emails. If you signed up with an unverified or made-up email and lose this key,{' '}
            <span className="underline font-black">your portfolio cannot be recovered.</span>
          </p>
        </div>

        <div className="p-4 bg-[#FFFDF5] border-[3px] border-[#121212] shadow-neo-sm flex flex-col gap-2 items-center text-center">
          <span className="text-[10px] font-mono font-black uppercase tracking-widest text-neutral-500 flex items-center gap-1">
            <KeyRound size={12} /> One-Time Backup Key
          </span>
          <code className="text-base sm:text-lg font-mono font-black tracking-wider text-[#121212] select-all break-all">
            {recoveryKey}
          </code>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <NeoButton
            type="button"
            variant="outline"
            size="sm"
            onClick={handleCopy}
            className="flex items-center justify-center gap-1.5"
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            <span>{copied ? 'Copied!' : 'Copy Key'}</span>
          </NeoButton>

          <NeoButton
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleDownload}
            className="flex items-center justify-center gap-1.5"
          >
            <Download size={14} />
            <span>{downloaded ? 'Downloaded .txt' : 'Download .txt'}</span>
          </NeoButton>
        </div>

        <label className="flex items-start gap-2.5 p-2.5 bg-neutral-50 border-2 border-[#121212] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
            className="mt-0.5 w-4 h-4 accent-[#121212] cursor-pointer"
          />
          <span className="text-xs font-bold text-[#121212]">
            I have saved my recovery key somewhere safe. I understand it will not be shown again.
          </span>
        </label>

        <NeoButton
          type="button"
          variant="primary"
          size="md"
          isFullWidth
          disabled={!confirmed}
          onClick={onClose}
        >
          Continue to Dashboard
        </NeoButton>
      </div>
    </NeoModal>
  );
};
