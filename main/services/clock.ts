let pinnedAt: number | null = null;

/** The current instant, or the one a test pinned. */
export function currentTime(): Date {
  return new Date(pinnedAt ?? Date.now());
}

/** SQLite CURRENT_TIMESTAMP format (`YYYY-MM-DD HH:MM:SS`, UTC). */
export function now(): string {
  return currentTime().toISOString().replace('T', ' ').replace(/\..*$/, '');
}

/** Test-only: pins the clock to an instant, or releases it with null. */
export function setClockForTests(at: Date | string | null): void {
  pinnedAt = at === null ? null : new Date(at).getTime();
}
