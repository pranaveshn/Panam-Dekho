/**
 * Extracts a clean, user-facing issue description from any thrown error,
 * stripping internal transport wrappers, request IDs, error class names, and stack traces.
 */
export function formatUserError(
  err: unknown,
  fallback = 'Something went wrong. Please try again.'
): string {
  const dataMsg = (err as { data?: unknown })?.data;
  const raw =
    typeof err === 'string'
      ? err
      : typeof dataMsg === 'string' && dataMsg.trim()
        ? dataMsg
        : (err as { message?: unknown })?.message
          ? String((err as { message: unknown }).message)
          : '';

  if (!raw.trim()) return fallback;

  const msg = raw
    .split(/\r?\n/)[0]
    .replace(/\[(?:CONVEX|Request\s*ID)[^\]]*\]/gi, ' ')
    .replace(/\s*\bCalled by client\.?$/i, '')
    .replace(/^(?:\s*(?:Server\s+Error|Uncaught(?:\s+[A-Za-z]*Error)?|[A-Za-z]*Error)\s*:?\s*)+/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!msg || /^(?:at\s+|https?:\/\/|\/)/i.test(msg)) {
    return fallback;
  }

  return msg.charAt(0).toUpperCase() + msg.slice(1);
}
