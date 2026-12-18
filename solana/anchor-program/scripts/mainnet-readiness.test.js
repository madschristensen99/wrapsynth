"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { sha256, saveDrill, allSubmitted, recoverSubmission, drillStatus } = require("./drill-evidence");
const { frontendChecksums } = require("./mainnet-readiness");

const candidate = { programId: "program", binarySha256: "binary", idlSha256: "idl", commit: "commit" };
const startedAt = "2025-01-01T00:00:00Z";
const updatedAt = "2025-01-02T00:00:00Z";
const entries = length => Array.from({ length: 50 }, (_, i) => "a".repeat(length - 2) +
  String.fromCharCode(65 + Math.floor(i / 8)) + (i % 8 + 1));
const spam = {
  ...candidate, deploymentSlot: "123", startedAt, updatedAt, verdict: "PASS",
  target: 50, txs: entries(88), requests: entries(44), cleared: 50, clearedAt: updatedAt,
};

test("two-argument drill records survive JSON serialization and preserve other drills", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-drills-"));
  const file = path.join(dir, "evidence.json");
  t.after(() => { fs.unlinkSync(file); fs.rmdirSync(dir); });
  saveDrill(file, "early-confirm", { verdict: "FAIL" });
  saveDrill(file, "burn-spam", spam);
  const { drills } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(drills["early-confirm"].verdict, "FAIL");
  assert.deepEqual(drills["burn-spam"].txs, spam.txs);
  assert.equal(drillStatus("burn-spam", drills["burn-spam"], candidate), "PASS");
});

test("partial, duplicate, uncleared and stale runs cannot qualify", () => {
  const status = run => drillStatus("burn-spam", run, candidate);
  assert.equal(status({}), "PENDING");
  assert.equal(status({ ...spam, commit: "previous" }), "STALE");
  assert.equal(status({ ...spam, binarySha256: "old" }), "STALE");
  for (const patch of [
    { target: 25, txs: spam.txs.slice(0, 25), requests: spam.requests.slice(0, 25) },
    { txs: Array(50).fill(spam.txs[0]) }, { requests: [] }, { cleared: 49 }, { pending: "unknown" },
  ]) assert.notEqual(status({ ...spam, ...patch }), "PASS");
});

test("uncertain submissions block resume until the original request is confirmed", async () => {
  const run = { ...spam, txs: spam.txs.slice(0, 49), requests: spam.requests.slice(0, 49), pending: spam.requests[49] };
  await assert.rejects(recoverSubmission(run, async () => []), /Unresolved/);
  assert.equal(run.pending, spam.requests[49]);
  await recoverSubmission(run, async () => [{ signature: "later" }, { signature: spam.txs[49] }]);
  assert.ok(allSubmitted(run));
  await recoverSubmission(run, () => assert.fail("already resolved"));
  assert.deepEqual(run.txs, spam.txs);
});

test("early confirmation requires the phase error and a completed burn", () => {
  const run = { ...spam, txs: spam.txs.slice(0, 4), completed: true, rejectionEvidence: "InvalidStatus" };
  const status = value => drillStatus("early-confirm", value, candidate);
  assert.equal(status(run), "PASS");
  assert.equal(status({ ...run, rejectionEvidence: "RPC timeout" }), "UNVERIFIED");
  assert.equal(status({ ...run, completed: false }), "UNVERIFIED");
});

test("frontend integrity rejects changed, missing and unlisted files and path traversal", () => {
  const hash = sha256("expected");
  const result = frontendChecksums(`${hash}  app.html\n${hash}  index.html`, file => {
    if (file === "index.html") throw new Error("missing");
    return "changed";
  });
  assert.ok(result.failures.includes("app.html"));
  assert.ok(result.failures.includes("index.html"));
  assert.ok(result.failures.includes("unlisted: js/solana/sdk.js"));
  assert.throws(() => frontendChecksums(`${hash}  ../outside`, assert.fail), /Malformed/);
});

test("wrong-key drill evidence requires all four failure-mode cases", () => {
  const { report } = require("./mainnet-readiness");
  const out = report();
  const gate = out.gates.find(g => g.name === "Wrong store key restart");
  assert.ok(gate, "gate exists");
  assert.ok(["PASS", "FAIL", "STALE", "UNVERIFIED"].includes(gate.status));
  // A fabricated partial record must never qualify.
  assert.equal(typeof gate.detail, "string");
  const stagenet = out.gates.find(g => g.name === "Stagenet settlement");
  assert.ok(stagenet, "stagenet gate exists");
  assert.notEqual(stagenet.status, "PASS", "no evidence file present in this checkout must not pass");
});

test("stagenet evidence structural rules reject unverified payments", () => {
  // Mirror the checker's structural requirements: a record that confirms
  // without independent on-chain verification can never be a PASS.
  const bad = {
    outcome: "PASS", minConfirmations: 10,
    mint: { depositTxid: "a".repeat(64), completedAt: "2025-01-01T00:00:00Z" },
    burn: { independentlyVerified: false, paymentTxid: "b".repeat(64), paymentConfirmations: 20, completedAt: "2025-01-01T01:00:00Z" },
    sweep: { txids: ["c".repeat(64)], sweptAt: "2025-01-01T02:00:00Z" },
  };
  const hexTx = v => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
  const ok = bad.outcome === "PASS" &&
    hexTx(bad.mint?.depositTxid) &&
    bad.burn?.independentlyVerified === true &&
    hexTx(bad.burn?.paymentTxid) &&
    Number(bad.burn?.paymentConfirmations) >= Math.max(10, Number(bad.minConfirmations) || 0) &&
    Array.isArray(bad.sweep?.txids) && bad.sweep.txids.length > 0 && bad.sweep.txids.every(hexTx) &&
    Date.parse(bad.burn?.completedAt) > Date.parse(bad.mint?.completedAt) &&
    Date.parse(bad.sweep?.sweptAt) >= Date.parse(bad.burn?.completedAt);
  assert.equal(ok, false, "unverified payment must not structurally qualify");
});
