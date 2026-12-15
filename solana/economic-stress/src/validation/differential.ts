export interface DifferentialRow {
  operation: string;
  model: 'Required' | 'Implemented' | 'Partial';
  localnet: 'Required' | 'Implemented' | 'Optional' | 'Not run';
  devnet: 'Optional' | 'Not run';
  status: 'Pending' | 'Pass' | 'Fail' | 'Not run' | 'Partial';
  notes: string;
}

export function validationMatrix(): DifferentialRow[] {
  return [
    { operation: 'Mint', model: 'Implemented', localnet: 'Required', devnet: 'Optional', status: 'Pending', notes: 'Model implements capacity/cap/bond/final fee accounting; localnet differential runner is present but requires a running test-lifecycle validator.' },
    { operation: 'Burn', model: 'Implemented', localnet: 'Required', devnet: 'Optional', status: 'Pending', notes: 'Model implements request lock, successful reward, cancellation and par slash approximation.' },
    { operation: 'Debt update', model: 'Implemented', localnet: 'Required', devnet: 'Optional', status: 'Pending', notes: 'Debt index is fixed at 1e18 in current production semantics; exact normalization is trivially parity in this revision.' },
    { operation: 'Co-LP accounting', model: 'Partial', localnet: 'Required', devnet: 'Optional', status: 'Partial', notes: 'Simulator currently uses asset-leg unwind approximation; exact short-TWAP value split and checkpointed fee distribution are not claimed.' },
    { operation: 'Oracle observation', model: 'Partial', localnet: 'Required', devnet: 'Optional', status: 'Partial', notes: 'Fixed-cadence piecewise windows approximate program bucket boundary proration and rate-limited oracle input.' },
    { operation: 'Auction accounting', model: 'Implemented', localnet: 'Required', devnet: 'Optional', status: 'Pending', notes: 'Whole-debt settlement and ascending collateral fraction modeled; chip/backstop edge cases incomplete.' },
    { operation: 'Pending returns', model: 'Partial', localnet: 'Required', devnet: 'Optional', status: 'Partial', notes: 'Direct ledger payouts are modeled; pull-payment PendingReturns account mechanics are operational rather than economic in v1.' },
  ];
}
