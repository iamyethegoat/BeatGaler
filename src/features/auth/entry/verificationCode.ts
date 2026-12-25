/** An emailed code as it is typed: its six digits, in two groups of three. */
export function formatVerificationCode(value: string): string {
  const digits = value.replace(/\D/g, "").slice(0, 6);
  return digits.length > 3 ? `${digits.slice(0, 3)}-${digits.slice(3)}` : digits;
}
