import fs from 'node:fs';
import path from 'node:path';
import { toCsv } from '../engine/metrics.js';

export function writeCsv(file: string, rows: Array<Record<string, unknown>>, columns?: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, toCsv(rows, columns));
}
