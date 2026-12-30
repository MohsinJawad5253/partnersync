/** True when the ISO text names a date that exists (V8 rolls 2026-02-31 over to March, which is not what was written). */
export function isRealInstant(iso: string): boolean {
  const parsed = new Date(iso);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso.slice(0, 10);
}
