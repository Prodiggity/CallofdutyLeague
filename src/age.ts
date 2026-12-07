/**
 * Age check: every player gives a date of birth (at sign-up, or on their next visit for older
 * accounts) and must be at least MIN_AGE (13, Richard's choice on 2026-12-07). It's self-declared, not an ID check.
 */
export const MIN_AGE = 13;

/**
 * Richard (2026-12-07): paid entry leagues and tournaments (not built yet) will need every entrant to
 * be at least this age. Use isAdult() for that check when paid events are added.
 */
export const PAID_EVENT_MIN_AGE = 18;
export function isAdult(birthDate: string | null | undefined, now = new Date()) {
  return !!birthDate && ageOn(birthDate, now) >= PAID_EVENT_MIN_AGE;
}

/** How long a browser that failed the age check can't try signing up again. */
export const AGE_BLOCK_COOKIE = "age_check";
export const AGE_BLOCK_SECONDS = 24 * 60 * 60;

/** Reads "YYYY-MM-DD" and returns it if it's a real date between 1900 and today, else null. */
export function cleanBirthDate(raw: unknown, now = new Date()) {
  const s = String(raw ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  if (y < 1900 || date.getTime() > now.getTime()) return null;
  return s;
}

/** Whole years old on the given day (UTC). */
export function ageOn(birthDate: string, now = new Date()) {
  const [y, mo, d] = birthDate.split("-").map(Number);
  let age = now.getUTCFullYear() - y;
  if (now.getUTCMonth() + 1 < mo || (now.getUTCMonth() + 1 === mo && now.getUTCDate() < d)) age--;
  return age;
}

/** The error for a missing or impossible date of birth. */
export function birthDateProblem(raw: unknown) {
  return String(raw ?? "").trim() ? "That date of birth isn't a real date. Please check it." : "Please enter your date of birth.";
}
export const UNDER_AGE_MESSAGE = `Sorry, you must be at least ${MIN_AGE} to use CoD Amateur League.`;
export const LOCKED_MESSAGE = `This account is locked because the date of birth given is under ${MIN_AGE}. If that was a mistake, send us a message from the Contact Us page.`;
