export class SimulationClock {
  now = 0;
  constructor(public readonly durationSeconds: number, public readonly stepSeconds: number) {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error('durationSeconds must be positive');
    if (!Number.isFinite(stepSeconds) || stepSeconds <= 0) throw new Error('stepSeconds must be positive');
  }
  advanceTo(target: number): void {
    if (target < this.now) throw new Error(`clock cannot move backwards ${this.now} -> ${target}`);
    this.now = Math.min(target, this.durationSeconds);
  }
  get done(): boolean { return this.now >= this.durationSeconds; }
}
