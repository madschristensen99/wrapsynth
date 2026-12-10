// alerts.js — small operator alerting helper.
//
// The LP server's security-critical failures are time-dependent: a correct
// action arriving after the claim/propose window is economically the same as no
// action at all. Alerts are therefore emitted ahead of the deadline, not only
// after a crank transaction has already failed.

export class Alerter {
  constructor({ log = console.log, webhookUrl = null, repeatMs = 300_000 }) {
    this.log = log;
    this.webhookUrl = webhookUrl;
    this.repeatMs = repeatMs;
    this.lastSent = new Map();
  }

  /** Emit at most one alert per key every repeatMs. */
  async alert(key, message, fields = {}) {
    const now = Date.now();
    const last = this.lastSent.get(key) || 0;
    if (now - last < this.repeatMs) return;
    this.lastSent.set(key, now);
    const line = `[alert] ${message}`;
    this.log(line);
    if (!this.webhookUrl) return;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: line, message, key, ...fields }),
        signal: controller.signal,
      });
      clearTimeout(timer);
    } catch (e) {
      this.log(`[alert] webhook delivery failed: ${e.message ?? e}`);
    }
  }
}
