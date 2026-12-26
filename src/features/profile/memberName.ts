/**
 * An @ in its two parts: the name, and the account's number after it («goat7» → «goat» and «7»), which is the account's for life.
 * An X username has no number. A name never ends in a digit (the server's rule), so «goat17» is not number 7.
 */
export function handleParts(handle: string, number: number | null | undefined): { name: string; digits: string } {
  const digits = /[0-9]+$/.exec(handle)?.[0] ?? "";
  return digits && digits === String(number) ? { name: handle.slice(0, -digits.length), digits } : { name: handle, digits: "" };
}

/** A person's name beside their number, which is said once: «goat» and «#7», also for an X username. */
export const memberName = (handle: string, number: number | null | undefined) => handleParts(handle, number).name;
