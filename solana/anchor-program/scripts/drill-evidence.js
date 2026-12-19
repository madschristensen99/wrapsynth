"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");

const sha256 = data => crypto.createHash("sha256").update(data).digest("hex");

function saveDrill(file, name, result) {
  const evidence = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { drills: {} };
  evidence.drills[name] = { ...result, updatedAt: new Date().toISOString() };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(evidence, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}

function distinct(entries, count, pattern) {
  return Array.isArray(entries) && entries.length === count && new Set(entries).size === count &&
    entries.every(value => typeof value === "string" && pattern.test(value));
}

function validProgress(run) {
  const count = run.txs?.length;
  return Number.isInteger(count) && count <= run.target &&
    distinct(run.txs, count, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/) &&
    distinct(run.requests, count, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/) &&
    (!run.pending || (count < run.target && !run.requests.includes(run.pending)));
}

function allSubmitted(run) {
  return Number.isInteger(run.target) && run.target >= 1 && run.target <= 50 &&
    !run.pending && validProgress(run) && run.txs.length === run.target;
}

async function recoverSubmission(run, lookup) {
  if (!validProgress(run)) throw new Error("Invalid request checkpoint");
  if (!run.pending) return;
  const history = await lookup(run.pending);
  // A lookup may prove that the permanent request PDA was never created (for
  // example when preflight simulation rejected the transaction before it was
  // broadcast). In that case there is nothing to recover and the checkpoint can
  // safely resume with a fresh request id.
  if (history === null) {
    delete run.pending;
    return;
  }
  const first = history.filter(tx => !tx.err).at(-1);
  if (!first || history.length >= 100 || run.txs.includes(first.signature)) {
    throw new Error("Unresolved submission; inspect before continuing");
  }
  run.txs.push(first.signature);
  run.requests.push(run.pending);
  delete run.pending;
}

function drillStatus(name, run, candidate) {
  if (!run || !Object.keys(run).length) return "PENDING";
  if (!candidate.binarySha256 || !candidate.programId || !run.deploymentSlot ||
      ["programId", "binarySha256", "commit", "idlSha256"].some(k => !candidate[k] || run[k] !== candidate[k])) {
    return "STALE";
  }
  if (run.verdict === "FAIL") return "FAIL";
  if (run.verdict !== "PASS") return "PENDING";
  const start = Date.parse(run.startedAt);
  const end = Date.parse(run.updatedAt);
  if (!(start <= end && end <= Date.now())) return "UNVERIFIED";
  if (name === "early-confirm" && run.rejectionEvidence === "InvalidStatus" && run.completed === true &&
      distinct(run.txs, 4, /^[1-9A-HJ-NP-Za-km-z]{64,88}$/)) return "PASS";
  if (name === "burn-spam" && allSubmitted(run) && run.cleared === run.target &&
      run.belowMinimumRejected === "BelowMinimumBurn" && run.thirdPartyCleanup === true &&
      Date.parse(run.clearedAt) >= start && Date.parse(run.clearedAt) <= end) return "PASS";
  return "UNVERIFIED";
}

module.exports = { sha256, saveDrill, allSubmitted, recoverSubmission, drillStatus };
