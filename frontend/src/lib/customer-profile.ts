/** Birthday (`MM-DD`) and tag fields shared by the customer forms; the API owns the validation. */

export const BIRTHDAY_DAYS = Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0'));
export const BIRTHDAY_MONTHS = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
export const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export function splitTags(text: string): string[] {
  return text
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '');
}

export interface BirthdayTagsDraft {
  birthdayMonth: string;
  birthdayDay: string;
  tags: string;
}

export function birthdayTagsDraft(
  customer?: { birthday?: string | null; tags?: string[] | null } | null,
): BirthdayTagsDraft {
  return {
    birthdayMonth: customer?.birthday?.slice(0, 2) ?? '',
    birthdayDay: customer?.birthday?.slice(3, 5) ?? '',
    tags: (customer?.tags ?? []).join(', '),
  };
}

export function birthdayFromDraft(draft: BirthdayTagsDraft): string | null {
  return draft.birthdayMonth && draft.birthdayDay
    ? `${draft.birthdayMonth}-${draft.birthdayDay}`
    : null;
}

/** Only the fields that differ from `saved`, so a save never clears values it did not show. */
export function changedBirthdayTags(
  draft: BirthdayTagsDraft,
  saved: BirthdayTagsDraft,
): { birthday?: string | null; tags?: string[] } {
  const changes: { birthday?: string | null; tags?: string[] } = {};
  if (birthdayFromDraft(draft) !== birthdayFromDraft(saved)) {
    changes.birthday = birthdayFromDraft(draft);
  }
  const tags = splitTags(draft.tags);
  if (JSON.stringify(tags) !== JSON.stringify(splitTags(saved.tags))) changes.tags = tags;
  return changes;
}
