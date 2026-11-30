const RECEIPT_TTL_MS = 4 * 60 * 60 * 1000;
const receiptKey = (sessionId: string) => `zaproll_checkin_${sessionId}`;

/** Keep attendee receipts scoped to a browser tab, expiring them after four hours. */
export function readCheckInReceipt(sessionId: string): Record<string, unknown> | null {
  if (!sessionId || typeof window === 'undefined') return null;
  const key = receiptKey(sessionId);
  try {
    let raw = window.sessionStorage.getItem(key);
    if (!raw) {
      // Migrate existing receipts once, then remove the persistent copy.
      raw = window.localStorage.getItem(key);
      if (raw) {
        window.localStorage.removeItem(key);
        const migrated = JSON.parse(raw);
        const checkedInAt = Date.parse(String(migrated?.checked_in_at || ''));
        window.sessionStorage.setItem(key, JSON.stringify({ ...migrated, expires_at: (Number.isFinite(checkedInAt) ? checkedInAt : Date.now()) + RECEIPT_TTL_MS }));
        raw = window.sessionStorage.getItem(key);
      }
    }
    if (!raw) return null;
    const receipt = JSON.parse(raw);
    const time = Date.parse(String(receipt?.checked_in_at || ''));
    const expiresAt = Number(receipt?.expires_at || (time + RECEIPT_TTL_MS));
    if (!receipt?.checkin_id || !Number.isFinite(time) || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    return receipt as Record<string, unknown>;
  } catch {
    try { window.sessionStorage.removeItem(key); } catch { /* Storage may be unavailable in private browsing. */ }
    return null;
  }
}

export function storeCheckInReceipt(sessionId: string, receipt: Record<string, unknown>) {
  if (!sessionId || typeof window === 'undefined') return;
  try { window.sessionStorage.setItem(receiptKey(sessionId), JSON.stringify({ ...receipt, expires_at: Date.now() + RECEIPT_TTL_MS })); } catch { /* The in-memory receipt remains usable. */ }
}

export function clearCheckInReceipt(sessionId: string) {
  if (!sessionId || typeof window === 'undefined') return;
  try { window.sessionStorage.removeItem(receiptKey(sessionId)); } catch { /* Storage may be unavailable. */ }
  try { window.localStorage.removeItem(receiptKey(sessionId)); } catch { /* Clean up old receipts when storage is available. */ }
}
