import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy } from 'lucide-react';
import { copyTextToClipboard } from '../../utils/clipboardUtils';

interface CopyButtonProps {
  text: string;
  ariaLabel?: string;
  idleLabel?: string;
  copiedLabel?: string;
  size?: 'sm' | 'xs';
  className?: string;
  onCopySuccess?: () => void;
  onCopyError?: (errorMessage: string) => void;
}

export const CopyButton: React.FC<CopyButtonProps> = ({
  text,
  ariaLabel = 'Copy to clipboard',
  idleLabel = 'Copy',
  copiedLabel = 'Copied!',
  size = 'sm',
  className = '',
  onCopySuccess,
  onCopyError
}) => {
  const [status, setStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    const result = await copyTextToClipboard(text);
    if (result.ok) {
      setErrorDetail(null);
      setStatus('copied');
      onCopySuccess?.();
      timerRef.current = window.setTimeout(() => {
        setStatus('idle');
        timerRef.current = null;
      }, 2000);
    } else {
      const msg = result.error || 'Clipboard access failed.';
      setErrorDetail(msg);
      setStatus('error');
      onCopyError?.(msg);
      timerRef.current = window.setTimeout(() => {
        setStatus('idle');
        setErrorDetail(null);
        timerRef.current = null;
      }, 3200);
    }
  };

  const sizeClasses =
    size === 'xs'
      ? 'min-h-[34px] sm:min-h-[28px] px-2.5 py-1 text-[11px]'
      : 'min-h-[36px] sm:min-h-[30px] px-3 py-1.5 sm:py-1 text-xs';

  const stateClasses =
    status === 'copied'
      ? 'bg-[#16A36A]/20 border-[#42D9A0]/80 text-[#42D9A0]'
      : status === 'error'
        ? 'bg-red-950/60 border-red-600/70 text-red-200'
        : 'bg-[#12231D] hover:bg-[#19352A] active:bg-[#16A36A]/25 border-[#19352A] hover:border-[#42D9A0]/60 text-[#A2B5AA] hover:text-[#F4F8F5]';

  return (
    <div className={`inline-flex items-center gap-2 shrink-0 ${className}`}>
      {status === 'error' && errorDetail && (
        <span
          role="status"
          aria-live="polite"
          className="text-[11px] text-red-300 max-w-[180px] truncate"
          title={errorDetail}
        >
          {errorDetail}
        </span>
      )}
      <button
        type="button"
        onClick={(e) => void handleCopy(e)}
        aria-label={ariaLabel}
        title={status === 'error' && errorDetail ? errorDetail : ariaLabel}
        className={`inline-flex items-center justify-center gap-1.5 rounded-lg border font-medium whitespace-nowrap shrink-0 cursor-pointer select-none touch-manipulation transition-all duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#42D9A0]/60 ${sizeClasses} ${stateClasses}`}
      >
        {status === 'copied' ? (
          <>
            <Check className="w-3.5 h-3.5 text-[#42D9A0] shrink-0" />
            <span>{copiedLabel}</span>
          </>
        ) : status === 'error' ? (
          <>
            <AlertTriangle className="w-3.5 h-3.5 text-red-300 shrink-0" />
            <span>Copy Failed</span>
          </>
        ) : (
          <>
            <Copy className="w-3.5 h-3.5 shrink-0" />
            <span>{idleLabel}</span>
          </>
        )}
      </button>
    </div>
  );
};
