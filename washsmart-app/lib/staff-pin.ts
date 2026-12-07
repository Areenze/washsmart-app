/* Server-only PIN hashing for partner attendant accounts
 * (migration_042). PINs are 4–6 digits chosen by the partner owner;
 * only a scrypt hash ("salt:hash", hex) is stored, in
 * partner_staff.pin_hash. Never import this from client code. */

import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export function isValidPin(pin: unknown): pin is string {
  return typeof pin === "string" && /^\d{4,6}$/.test(pin);
}

export function hashPin(pin: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(pin, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPin(pin: string, stored: string): boolean {
  const [salt, hash] = (stored ?? "").split(":");
  if (!salt || !hash) return false;
  try {
    const calc = scryptSync(pin, salt, 32);
    const expected = Buffer.from(hash, "hex");
    return calc.length === expected.length && timingSafeEqual(calc, expected);
  } catch {
    return false;
  }
}
