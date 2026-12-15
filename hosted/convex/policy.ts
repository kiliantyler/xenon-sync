export const challengeMs = 120_000;
export const sessionMs = 900_000;
export const sessionLimit = 8;
export const registrationEnabled = () => process.env.XENON_REGISTRATION === "true";

export function relyingParty() {
  const id = process.env.XENON_RP_ID;
  if (!id || id.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(id)) {
    throw new Error("Invalid relying party");
  }
  return { id, origin: "https://" + id };
}

export function limit(name: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER) {
  const value = process.env["XENON_" + name];
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > maximum || String(n) !== value) throw new Error("Invalid limit");
  return n;
}
