import crypto from 'node:crypto';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58Encode(buf: Buffer | Uint8Array): string {
  const bytes = [...buf];
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = BigInt('0x' + (bytes.length ? Buffer.from(bytes).toString('hex') || '0' : '0'));
  let out = '';
  while (n > 0n) {
    const mod = n % 58n;
    out = B58[Number(mod)] + out;
    n /= 58n;
  }
  return '1'.repeat(zeros) + (out || (zeros ? '' : '1'));
}

export function anchorDiscriminator(name: string): Buffer {
  return crypto.createHash('sha256').update(`account:${name}`).digest().subarray(0, 8);
}

export class JsonRpcClient {
  private id = 0;
  constructor(public readonly url: string) {}
  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    const res = await fetch(this.url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
    });
    if (!res.ok) throw new Error(`RPC HTTP ${res.status} from ${this.url}`);
    const json = await res.json() as any;
    if (json.error) throw new Error(`RPC ${method} error: ${JSON.stringify(json.error)}`);
    return json.result as T;
  }
}

export function u64le(buf: Buffer, off: number): bigint {
  if (buf.length < off + 8) return 0n;
  return buf.readBigUInt64LE(off);
}
export function i64le(buf: Buffer, off: number): bigint {
  if (buf.length < off + 8) return 0n;
  return buf.readBigInt64LE(off);
}
export function u128le(buf: Buffer, off: number): bigint {
  if (buf.length < off + 16) return 0n;
  return buf.readBigUInt64LE(off) + (buf.readBigUInt64LE(off + 8) << 64n);
}
export function u32le(buf: Buffer, off: number): number {
  return buf.length < off + 4 ? 0 : buf.readUInt32LE(off);
}
