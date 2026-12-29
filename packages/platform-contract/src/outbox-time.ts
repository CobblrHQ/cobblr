const PREFIX = "outbox:occurred-at:";

export function outboxTime(row: { completed: string[]; attempts: number; next_attempt_at: Date }): string | undefined {
  const saved = row.completed.find((key) => key.startsWith(PREFIX));
  if (saved) return saved.slice(PREFIX.length) || undefined;
  // An older retry has already moved its due date; its original time is unknown.
  return row.attempts === 0 ? new Date(new Date(row.next_attempt_at).getTime() - 60_000).toISOString() : undefined;
}

export function withOutboxTime(completed: string[], time: string | undefined): string[] {
  return [...completed.filter((key) => !key.startsWith(PREFIX)), PREFIX + (time ?? "")];
}
