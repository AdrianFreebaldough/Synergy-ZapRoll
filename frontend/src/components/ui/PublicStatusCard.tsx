import React from 'react';

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'error';

interface PublicStatusCardProps {
  title: string;
  description?: React.ReactNode;
  tone?: Tone;
  statusLabel?: string;
  actionLabel?: string;
  onAction?: () => void;
  children?: React.ReactNode;
  className?: string;
}

const toneStyles: Record<Tone, { badge: string; dot: string }> = {
  neutral: { badge: 'border-white/10 bg-white/[0.04] text-app-text-secondary', dot: 'bg-slate-400' },
  info: { badge: 'border-sky-300/15 bg-sky-300/[0.06] text-sky-100/80', dot: 'bg-sky-300/70' },
  success: { badge: 'border-emerald-300/15 bg-emerald-300/[0.06] text-emerald-100/80', dot: 'bg-emerald-300/70' },
  warning: { badge: 'border-amber-300/15 bg-amber-300/[0.06] text-amber-100/80', dot: 'bg-amber-300/80' },
  error: { badge: 'border-rose-300/15 bg-rose-300/[0.06] text-rose-100/80', dot: 'bg-rose-300/80' },
};

const PublicStatusCard: React.FC<PublicStatusCardProps> = ({
  title,
  description,
  tone = 'neutral',
  statusLabel,
  actionLabel,
  onAction,
  children,
  className = '',
}) => {
  const styles = toneStyles[tone];
  const liveRole = tone === 'error' || tone === 'warning' ? 'alert' : 'status';

  return (
    <section role={liveRole} aria-live={liveRole === 'alert' ? 'assertive' : 'polite'} className={`glass-card mx-auto w-full max-w-lg rounded-2xl border border-white/[0.08] p-6 text-center shadow-xl shadow-black/10 sm:p-8 ${className}`}>
      <div className={`mx-auto inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] ${styles.badge}`}>
        <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${styles.dot}`} />
        {statusLabel || tone}
      </div>
      <h1 className="mt-4 text-xl font-semibold tracking-tight text-white sm:text-2xl">{title}</h1>
      {description && <div className="mx-auto mt-2 max-w-md text-sm leading-6 text-app-text-secondary">{description}</div>}
      {children && <div className="mx-auto mt-4 max-w-md text-sm leading-6 text-app-text-secondary">{children}</div>}
      {onAction && actionLabel && (
        <div className="mt-6 border-t border-white/[0.08] pt-5">
          <button type="button" onClick={onAction} className="inline-flex min-h-10 items-center justify-center rounded-lg border border-white/15 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40">
            {actionLabel}
          </button>
        </div>
      )}
    </section>
  );
};

export default PublicStatusCard;
