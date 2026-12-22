// Small formatting helpers shared by the checks and the reports.

/**
 * A number rounded to some decimal places, as text. Rounds from the number's exact stored value,
 * with exact ties going to the even digit, so results match Python's round() and format().
 * (JavaScript's own formatting rounds 0.805 to 0.80; Python, and this, give 0.81.)
 */
export function fixed(value: number, digits: number): string {
  const exact = Math.abs(value).toPrecision(100); // every digit of the stored value
  if (!Number.isFinite(value) || exact.includes("e")) return value.toFixed(digits); // far too small or large to tie
  const [whole = "0", fraction = ""] = exact.split(".");
  const padded = fraction.padEnd(digits + 1, "0");
  let kept = BigInt(whole + padded.slice(0, digits));
  const rest = padded.slice(digits);
  if (rest[0]! > "5" || (rest[0] === "5" && (/[1-9]/.test(rest.slice(1)) || kept % 2n === 1n))) kept += 1n;
  const text = kept.toString().padStart(digits + 1, "0");
  return (value < 0 ? "-" : "") + (digits ? `${text.slice(0, -digits)}.${text.slice(-digits)}` : text);
}

/** A number with thousands separators, such as 4,140.60. */
export function number(value: number, digits = 0): string {
  const [whole = "", fraction] = fixed(value, digits).split(".");
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction === undefined ? "" : "." + fraction);
}

/** "~$4,141", or "≥$14,600" for a lower bound. */
export function usd(amount: number | undefined, lowerBound = false): string {
  if (amount === undefined) return "n/a";
  if (amount < 1) return "<$1";
  return (lowerBound ? "≥" : "~") + "$" + number(amount);
}

export const hourly = (amount: number | undefined) => (amount === undefined ? "n/a" : `$${number(amount, 2)}/h`);

/** Show only the first 4 and last 4 characters of an access key ID. */
export const maskKey = (keyId: string | undefined) => (!keyId || keyId.length < 10 ? "****" : `${keyId.slice(0, 4)}…${keyId.slice(-4)}`);

export const maskAccount = (accountId: string | undefined) =>
  !accountId || accountId.length < 8 ? accountId || "unknown" : `${accountId.slice(0, 4)}••••${accountId.slice(-4)}`;

export function ageDays(time: Date | string | undefined, now: Date): number | undefined {
  if (time === undefined) return undefined;
  const ms = (typeof time === "string" ? new Date(time) : time).getTime();
  return Number.isNaN(ms) ? undefined : (now.getTime() - ms) / 86_400_000;
}

export function age(days: number | undefined): string {
  if (days === undefined) return "unknown age";
  if (days < 1) return number(Math.max(days * 24, 0)) + "h";
  return number(days) + "d";
}

export const tag = (tags: { Key?: string; Value?: string }[] | undefined, key: string) => tags?.find((t) => t.Key === key)?.Value;

/** Wrap text to a width, like Python's textwrap.fill but only breaking at spaces. */
export function wrap(text: string, width: number, first: string, rest: string): string {
  const lines: string[] = [];
  let line = first;
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const prefix = lines.length ? rest : first;
    if (line.length > prefix.length && line.length + 1 + word.length > width) {
      lines.push(line);
      line = rest + word;
    } else {
      line += (line.length > prefix.length ? " " : "") + word;
    }
  }
  lines.push(line);
  return lines.join("\n");
}
