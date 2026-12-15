import { ProtocolModel } from '../models/protocol.js';
import { InvariantViolation } from '../types.js';

export function evaluateInvariants(protocol: ProtocolModel, now: number): InvariantViolation[] {
  return protocol.checkInvariants(now);
}

export function assertNoAccountingViolations(violations: InvariantViolation[]): void {
  const bad = violations.filter(v => v.severity === 'accounting');
  if (bad.length) throw new Error(`accounting invariant failure: ${bad.map(v => `${v.code}:${v.message}`).join('; ')}`);
}
