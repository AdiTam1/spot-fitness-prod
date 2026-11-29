/**
 * Shared password policy (safe to import from client and server code).
 * Enforced when a password is CHOSEN or CHANGED. Login never applies it, so existing
 * accounts with shorter passwords keep working until their password is changed.
 */
export const MIN_PASSWORD_LENGTH = 8;

export const PASSWORD_TOO_SHORT_MESSAGE_HE = `הסיסמה חייבת להכיל לפחות ${MIN_PASSWORD_LENGTH} תווים`;

export function isPasswordLongEnough(raw: string): boolean {
  return raw.trim().length >= MIN_PASSWORD_LENGTH;
}
