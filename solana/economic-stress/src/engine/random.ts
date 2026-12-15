/** Deterministic SplitMix64/mulberry-style randomness. No entropy source is used. */
export class SeededRandom {
  private state: bigint;

  constructor(seed: number | bigint) {
    this.state = BigInt.asUintN(64, BigInt(seed));
  }

  snapshot(): bigint { return this.state; }

  nextU64(): bigint {
    this.state = BigInt.asUintN(64, this.state + 0x9e3779b97f4a7c15n);
    let z = this.state;
    z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    return z ^ (z >> 31n);
  }

  /** Uniform float in [0,1). Statistical use only, never token accounting. */
  nextFloat(): number {
    return Number(this.nextU64() >> 11n) / 0x20000000000000;
  }

  nextRange(min: number, max: number): number {
    return min + (max - min) * this.nextFloat();
  }

  nextNormal(): number {
    let u = 0;
    while (u === 0) u = this.nextFloat();
    const v = this.nextFloat();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  /** Symmetric heavy-tail factor around one; used only for stochastic prices. */
  nextHeavyTailScale(df = 4): number {
    const z = this.nextNormal();
    let chi = 0;
    for (let i = 0; i < df; i++) {
      const g = this.nextNormal();
      chi += g * g;
    }
    return (z / Math.sqrt(Math.max(chi / df, 1e-12)));
  }

  fork(label: number): SeededRandom {
    return new SeededRandom(BigInt.asUintN(64, this.nextU64() ^ BigInt(label)));
  }
}
