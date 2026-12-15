import { InvariantViolation } from '../types.js';

/**
 * Strict integer ownership ledger. Every economic token unit must either be in
 * a named wallet/account or be explicitly burned/retired. BigInt arithmetic is
 * authoritative; floats are never accepted here.
 */
export class Ledger {
  private balances = new Map<string, bigint>();
  readonly injections = new Map<string, bigint>(); // asset => cumulative initial/external funding
  readonly burns = new Map<string, bigint>();

  key(owner: string, asset: string): string { return `${owner}:${asset}`; }
  get(owner: string, asset: string): bigint { return this.balances.get(this.key(owner, asset)) ?? 0n; }
  set(owner: string, asset: string, amount: bigint): void {
    if (amount < 0n) throw new Error(`negative ledger set ${owner}/${asset}: ${amount}`);
    this.balances.set(this.key(owner, asset), amount);
  }
  credit(owner: string, asset: string, amount: bigint, source = 'initial'): void {
    if (amount < 0n) throw new Error(`negative credit ${owner}/${asset}: ${amount}`);
    if (amount === 0n) return;
    this.set(owner, asset, this.get(owner, asset) + amount);
    this.injections.set(asset, (this.injections.get(asset) ?? 0n) + amount);
  }
  debit(owner: string, asset: string, amount: bigint): void {
    if (amount < 0n) throw new Error(`negative debit ${owner}/${asset}: ${amount}`);
    if (amount === 0n) return;
    const next = this.get(owner, asset) - amount;
    if (next < 0n) throw new Error(`insufficient ${asset} for ${owner}: have ${this.get(owner, asset)}, need ${amount}`);
    this.set(owner, asset, next);
  }
  transfer(from: string, to: string, asset: string, amount: bigint): void {
    if (amount === 0n) return;
    this.debit(from, asset, amount);
    this.set(to, asset, this.get(to, asset) + amount);
  }
  burn(owner: string, asset: string, amount: bigint): void {
    if (amount === 0n) return;
    this.debit(owner, asset, amount);
    this.burns.set(asset, (this.burns.get(asset) ?? 0n) + amount);
  }
  mintTo(owner: string, asset: string, amount: bigint): void {
    // Protocol issuance is still a deliberate, visible capital creation event.
    this.credit(owner, asset, amount, 'protocol-issuance');
  }
  total(asset: string): bigint {
    let total = 0n;
    for (const [k, v] of this.balances) if (k.endsWith(`:${asset}`)) total += v;
    return total;
  }
  entries(): Array<[string, bigint]> { return [...this.balances.entries()]; }
  snapshot(): Record<string, string> {
    return Object.fromEntries([...this.balances.entries()].sort().map(([k, v]) => [k, v.toString()]));
  }
  validateNonNegative(now: number, violations: InvariantViolation[]): void {
    for (const [k, v] of this.balances) {
      if (v < 0n) violations.push({ timeSeconds: now, code: 'NEGATIVE_BALANCE', message: `${k}=${v}`, severity: 'accounting' });
    }
  }
}
