import { randomUUID } from "node:crypto";
import { DomainError } from "../../shared/errors.ts";

export const RATE_SCALE = 100_000_000n;
/** Decimal arithmetic only: no floating-point money or fixed USDT/USDC parity. */
export function scaledRate(value: unknown): bigint {
  const s = typeof value === "number" ? String(value) : value;
  if (typeof s !== "string" || !/^\d{1,6}(\.\d{1,8})?$/.test(s)) throw new Error("invalid rate");
  const [whole, fraction = ""] = s.split(".");
  const n = BigInt(whole) * RATE_SCALE + BigInt(fraction.padEnd(8, "0"));
  if (n <= 0n) throw new Error("rate must be positive");
  return n;
}
export function rateString(n: bigint): string {
  return `${n / RATE_SCALE}.${(n % RATE_SCALE).toString().padStart(8, "0")}`;
}
export interface FxSnapshot {
  /** BOB paid to buy one USDC / BOB received when selling one USDC. */
  buyUsdcBob: string;
  sellUsdcBob: string;
  observedAt: string;
  source: string;
  basis: string;
}
export interface FxProvider {
  id: string;
  fetch(): Promise<FxSnapshot>;
}
export interface FxRates extends FxSnapshot {
  fetchedAt: string;
  expiresAt: string;
  cached: boolean;
  degraded: boolean;
}
export interface FxQuote {
  id: string;
  from: "BOB" | "USDC";
  to: "BOB" | "USDC";
  inputAmount: string;
  outputAmount: string;
  outputAmountAtomic: string;
  rateBobPerUsdc: string;
  rates: FxRates;
  /** Market reference, not an executable exchange order or bank deposit confirmation. */
  indicative: true;
}

export class FxService {
  private cache?: { snapshot: FxSnapshot; fetchedAt: number; degraded: boolean };
  private pending?: Promise<FxRates>;
  private readonly cooldown = new Map<string, number>();
  constructor(private readonly d: {
    providers: readonly FxProvider[];
    now?: () => number;
    cacheMs: number;
    maxAgeMs: number;
    cooldownMs: number;
    quoteTtlMs: number;
  }) {}
  private now(): number { return this.d.now?.() ?? Date.now(); }
  private valid(s: FxSnapshot): boolean {
    try {
      scaledRate(s.buyUsdcBob); scaledRate(s.sellUsdcBob);
      const age = this.now() - Date.parse(s.observedAt);
      return Number.isFinite(age) && age >= -30_000 && age < this.d.maxAgeMs && s.source.length > 0 && s.basis.length > 0;
    } catch { return false; }
  }
  private result(cached: boolean, degraded: boolean): FxRates {
    const c = this.cache!;
    const expires = Math.min(c.fetchedAt + this.d.quoteTtlMs, Date.parse(c.snapshot.observedAt) + this.d.maxAgeMs);
    return { ...c.snapshot, fetchedAt: new Date(c.fetchedAt).toISOString(), expiresAt: new Date(expires).toISOString(), cached, degraded: degraded || c.degraded };
  }
  rates(): Promise<FxRates> {
    if (this.cache && this.valid(this.cache.snapshot) && this.now() - this.cache.fetchedAt < this.d.cacheMs && this.now() < Date.parse(this.result(true, false).expiresAt)) {
      return Promise.resolve(this.result(true, false));
    }
    if (this.pending) return this.pending;
    this.pending = this.refresh().finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private async refresh(): Promise<FxRates> {
    for (const [index, provider] of this.d.providers.entries()) {
      if ((this.cooldown.get(provider.id) ?? 0) > this.now()) continue;
      try {
        const snapshot = await provider.fetch();
        if (!this.valid(snapshot)) throw new Error("invalid or stale snapshot");
        this.cache = { snapshot, fetchedAt: this.now(), degraded: index > 0 };
        this.cooldown.delete(provider.id);
        return this.result(false, index > 0);
      } catch {
        // Errors can contain provider credentials/URLs: never expose their raw text.
        this.cooldown.set(provider.id, this.now() + this.d.cooldownMs);
      }
    }
    if (this.cache && this.valid(this.cache.snapshot) && this.now() < Date.parse(this.result(true, true).expiresAt)) return this.result(true, true);
    throw new DomainError("SERVICE_UNAVAILABLE", "no fresh exchange-rate provider available");
  }
  async quote(amount: string, from: "BOB" | "USDC", to: "BOB" | "USDC"): Promise<FxQuote> {
    if (from === to) throw new DomainError("INVALID_INPUT", "currencies must differ");
    const decimals = from === "BOB" ? 2 : 6;
    const pattern = new RegExp(`^\\d{1,9}(\\.\\d{1,${decimals}})?$`);
    if (!pattern.test(amount)) throw new DomainError("INVALID_INPUT", "invalid decimal amount");
    const [whole, fraction = ""] = amount.split(".");
    const input = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0"));
    if (input <= 0n) throw new DomainError("INVALID_INPUT", "amount must be positive");
    const rates = await this.rates();
    const rate = scaledRate(from === "BOB" ? rates.buyUsdcBob : rates.sellUsdcBob);
    // Both directions round output down. One cent = 10,000 USDC atoms / BOB-per-USDC.
    const output = from === "BOB" ? input * 10_000n * RATE_SCALE / rate : input * rate / (10_000n * RATE_SCALE);
    if (output === 0n) throw new DomainError("INVALID_INPUT", "amount below output precision");
    const precision = to === "BOB" ? 2 : 6;
    const scale = 10n ** BigInt(precision);
    return {
      id: `fxq_${randomUUID()}`, from, to, inputAmount: amount,
      outputAmount: `${output / scale}.${(output % scale).toString().padStart(precision, "0")}`,
      outputAmountAtomic: output.toString(), rateBobPerUsdc: rateString(rate), rates, indicative: true,
    };
  }
}
