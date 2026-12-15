export interface SimulationEvent<T = Record<string, unknown>> {
  time: number;
  priority: number;
  sequence: number;
  type: string;
  payload: T;
}

export class EventQueue {
  private items: SimulationEvent[] = [];
  private sequence = 0;

  push(time: number, type: string, payload: Record<string, unknown> = {}, priority = 10): void {
    if (!Number.isFinite(time) || time < 0) throw new Error(`invalid event time ${time}`);
    this.items.push({ time, priority, sequence: this.sequence++, type, payload });
    this.items.sort((a, b) => a.time - b.time || a.priority - b.priority || a.sequence - b.sequence);
  }

  peekTime(): number | undefined { return this.items[0]?.time; }

  popDue(now: number): SimulationEvent[] {
    const due: SimulationEvent[] = [];
    while (this.items.length && this.items[0].time <= now) due.push(this.items.shift()!);
    return due;
  }

  get size(): number { return this.items.length; }
}
