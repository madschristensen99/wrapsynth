import fs from 'node:fs';
import { HistoricalPriceRow } from '../models/priceProcess.js';

export interface HistoricalDataQuality {
  rows: number;
  firstTimestamp: number;
  lastTimestamp: number;
  missingIntervals: Array<{ from: number; to: number; seconds: number }>;
  duplicatesRejected: number;
  provenance: string;
  warnings: string[];
}

export function parseHistoricalCsv(file: string): { rows: HistoricalPriceRow[]; quality: HistoricalDataQuality } {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#'));
  if (!lines.length) throw new Error('empty historical CSV');
  const header = lines[0].split(',').map(s => s.trim());
  if (header.join(',') !== 'timestamp,sol_usd,xmr_usd') throw new Error(`historical CSV header must be timestamp,sol_usd,xmr_usd; got ${header.join(',')}`);
  const rows: HistoricalPriceRow[] = [];
  const seen = new Set<number>();
  let duplicatesRejected = 0;
  const warnings: string[] = [];
  for (const [i, line] of lines.slice(1).entries()) {
    const [ts, sol, xmr] = line.split(',').map(s => s.trim());
    let timestamp = Number(ts);
    if (ts.includes('-')) timestamp = Date.parse(ts) / 1000;
    const solUsd = Number(sol), xmrUsd = Number(xmr);
    if (!Number.isFinite(timestamp) || timestamp <= 0) throw new Error(`invalid timestamp at line ${i + 2}`);
    if (!Number.isFinite(solUsd) || solUsd <= 0 || !Number.isFinite(xmrUsd) || xmrUsd <= 0) throw new Error(`invalid price at line ${i + 2}`);
    timestamp = Math.floor(timestamp);
    if (seen.has(timestamp)) { duplicatesRejected++; continue; }
    seen.add(timestamp);
    rows.push({ timestamp, solUsd, xmrUsd });
  }
  rows.sort((a, b) => a.timestamp - b.timestamp);
  const missingIntervals: HistoricalDataQuality['missingIntervals'] = [];
  for (let i = 1; i < rows.length; i++) {
    const gap = rows[i].timestamp - rows[i - 1].timestamp;
    const expected = i > 1 ? rows[i - 1].timestamp - rows[i - 2].timestamp : gap;
    // Do not fabricate or silently interpolate long gaps. Small irregularity is
    // accepted for arbitrary-interval input; material gaps are explicit.
    if (gap > Math.max(2 * expected, 3600 * 2)) missingIntervals.push({ from: rows[i - 1].timestamp, to: rows[i].timestamp, seconds: gap });
  }
  if (!rows.length) throw new Error('no valid historical rows');
  return {
    rows,
    quality: {
      rows: rows.length,
      firstTimestamp: rows[0].timestamp,
      lastTimestamp: rows[rows.length - 1].timestamp,
      missingIntervals,
      duplicatesRejected,
      provenance: file,
      warnings,
    },
  };
}

export function worstRelativeMovement(rows: HistoricalPriceRow[], windowSeconds: number): { start: number; end: number; changeFraction: number; startRatio: number; endRatio: number } | null {
  let worst: ReturnType<typeof worstRelativeMovement> = null;
  let j = 0;
  for (let i = 0; i < rows.length; i++) {
    while (j < i && rows[j].timestamp < rows[i].timestamp - windowSeconds) j++;
    const start = rows[j];
    const end = rows[i];
    if (!start || end.timestamp - start.timestamp < windowSeconds * 0.8) continue;
    const sr = start.xmrUsd / start.solUsd;
    const er = end.xmrUsd / end.solUsd;
    const adverse = er / sr - 1;
    if (!worst || adverse > worst.changeFraction) worst = { start: start.timestamp, end: end.timestamp, changeFraction: adverse, startRatio: sr, endRatio: er };
  }
  return worst;
}
