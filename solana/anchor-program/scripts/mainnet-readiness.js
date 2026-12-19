#!/usr/bin/env node
"use strict";

// Offline only: no wallet, RPC client, environment loader or daemon imports.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { sha256, drillStatus } = require("./drill-evidence");

const root = path.resolve(__dirname, "../../..");
const anchor = "solana/anchor-program";
const evidencePath = `${anchor}/devnet/devnet-drill-evidence.json`;
const read = file => fs.readFileSync(path.join(root, file));
const json = file => JSON.parse(read(file).toString());
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

function frontendChecksums(manifest, load) {
  const hashes = {};
  const failures = [];
  for (const line of manifest.trimEnd().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})  ([\w./-]+)$/.exec(line);
    if (!match || path.isAbsolute(match[2]) || match[2].split("/").includes("..") ||
        Object.hasOwn(hashes, match[2])) throw new Error("Malformed frontend checksum manifest");
    const [, expected, file] = match;
    try {
      hashes[file] = sha256(load(file));
    } catch {
      hashes[file] = null;
    }
    if (hashes[file] !== expected) failures.push(file);
  }
  for (const file of ["app.html", "account.html", "index.html", "deployment.solana.json",
    "js/main.js", "js/account.js", "js/secretStore.js", "js/solana/solanaApp.js", "js/solana/sdk.js"]) {
    if (!Object.hasOwn(hashes, file)) failures.push(`unlisted: ${file}`);
  }
  return { hashes, failures };
}

function report() {
  const candidate = {};
  const gates = [];
  const add = (name, status, detail = "") => gates.push({ name, status, detail });
  function check(name, verify) {
    try {
      const [ok, detail] = verify();
      add(name, ok ? "PASS" : "FAIL", detail);
    } catch (error) {
      add(name, "UNVERIFIED", error.code || "invalid input");
    }
  }

  check("Release freeze", () => {
    candidate.commit = git("rev-parse", "HEAD");
    candidate.lpTree = git("rev-parse", "HEAD:solana/lp-server");
    candidate.tags = git("tag", "--points-at", "HEAD", "--list", "solana-mainnet-*").split("\n").filter(Boolean);
    // Evidence is generated after freezing and is itself tracked in this repository.
    candidate.dirty = !!git("--no-optional-locks", "status", "--porcelain", "--", ".", `:(exclude)${evidencePath}`);
    const tagged = candidate.tags.some(tag => /^solana-mainnet-(rc\d+|freeze-\d{4}-\d\d-\d\d)$/.test(tag));
    return [tagged && !candidate.dirty, `${candidate.tags.join(", ") || "untagged"}; ${candidate.dirty ? "dirty" : "clean"}`];
  });
  check("Production binary", () => {
    candidate.binarySha256 = sha256(read(`${anchor}/target/deploy/wrapsynth_vault_manager.so`));
    return [candidate.binarySha256 === read(`${anchor}/PRODUCTION_SHA256`).toString().trim(), candidate.binarySha256];
  });
  check("IDL parity", () => {
    const idl = read(`${anchor}/target/idl/wrapsynth_vault_manager.json`);
    candidate.idlSha256 = sha256(idl);
    const generated = JSON.parse(idl.toString());
    candidate.programId = generated.address;
    return [JSON.stringify(generated) === JSON.stringify(json("solana/frontend/idl.json"))];
  });
  check("Program IDs", () => {
    const source = read(`${anchor}/programs/wrapsynth-vault-manager/src/lib.rs`).toString();
    const config = read(`${anchor}/Anchor.toml`).toString();
    const ids = ["devnet", "mainnet"].map(cluster => config.split(`[programs.${cluster}]`)[1]
      ?.split("[")[0].match(/^wrapsynth_vault_manager\s*=\s*"([^"]+)"/m)?.[1]);
    ids.push(source.match(/^declare_id!\("([^"]+)"\);/m)?.[1], json("frontend/deployment.solana.json").programId);
    return [!!candidate.programId && ids.every(id => id === candidate.programId), candidate.programId];
  });
  check("Frontend integrity", () => {
    const { hashes, failures } = frontendChecksums(read("frontend/SHA256SUMS").toString(), file => read(`frontend/${file}`));
    candidate.frontend = hashes;
    return [!failures.length, failures.join(", ")];
  });
  check("Mainnet manifest target", () => {
    const manifest = json("frontend/deployment.solana.json");
    return [manifest.cluster === "mainnet-beta" && Array.isArray(manifest.externalPools) &&
      manifest.externalPools.length > 0, `${manifest.cluster}; ${manifest.externalPools?.length ?? 0} external pools`];
  });

  let drills;
  try {
    drills = json(evidencePath).drills;
    if (!drills || typeof drills !== "object" || Array.isArray(drills)) throw new Error();
  } catch (error) {
    drills = error.code === "ENOENT" ? {} : null;
  }
  for (const name of ["burn-spam", "early-confirm"]) {
    const run = drills?.[name];
    const status = drills ? drillStatus(name, run, candidate) : "UNVERIFIED";
    const progress = name === "burn-spam" && run?.target
      ? `; ${run.cleared ?? 0}/${run.target} cleared` : "";
    add(name, status, (run?.verdict || "no usable result") + progress);
  }
  const spam = drills?.["burn-spam"];
  const early = drills?.["early-confirm"];
  const recovery = gates.slice(-2).every(gate => gate.status === "PASS") &&
    early.deploymentSlot === spam.deploymentSlot && Date.parse(early.startedAt) > Date.parse(spam.clearedAt);
  add("Post-backlog burn", recovery ? "PASS" : "PENDING");

  // Wrong-store-key restart drill: structurally verified local evidence.
  // PASS requires every failure-mode case proven against a spawned server
  // process, bound to this exact commit. A missing or stale record can never
  // qualify — the drill is cheap enough to rerun after any freeze change.
  add("Wrong store key restart", ...(() => {
    let ev;
    try {
      ev = json("solana/lp-server/wrong-key-drill-evidence.json");
    } catch {
      return ["UNVERIFIED", "no drill evidence"];
    }
    if (ev.gitCommit && candidate.commit && ev.gitCommit !== candidate.commit) {
      return ["STALE", `evidence commit ${ev.gitCommit.slice(0, 8)}`];
    }
    const t = ev.tests || {};
    const a = t.A_wrong_store_key || {};
    const b = t.B_correct_restart || {};
    const cc = t.C_wrong_secret_seed || {};
    const d = t.D_recovery_continuity || {};
    const ok = ev.outcome === "PASS" && ev.drill === "wrong-store-key-restart" &&
      a.exitedWithinWindow === true && a.exitCode !== 0 && a.decryptFailure === true &&
      cc.exitedWithinWindow === true && cc.exitCode !== 0 && cc.seedMismatch === true &&
      b.decryptFailure === false && b.seedMismatch === false &&
      d.entriesIntact === true;
    return [ok ? "PASS" : "FAIL", ok ? "all four restart cases proven" : "incomplete or incorrect drill evidence"];
  })());

  // Stagenet settlement rehearsal: structurally verified evidence of a real
  // mint + burn + user sweep with independent on-chain payment verification.
  add("Stagenet settlement", ...(() => {
    let ev;
    try {
      ev = json("solana/lp-server/stagenet-rehearsal-evidence.json");
    } catch {
      return ["UNVERIFIED", "no rehearsal evidence"];
    }
    if (ev.gitCommit && candidate.commit && ev.gitCommit !== candidate.commit) {
      return ["STALE", `evidence commit ${ev.gitCommit.slice(0, 8)}`];
    }
    const hexTx = v => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v);
    const ok = ev.outcome === "PASS" &&
      hexTx(ev.mint?.depositTxid) &&
      ev.burn?.independentlyVerified === true &&
      hexTx(ev.burn?.paymentTxid) &&
      Number(ev.burn?.paymentConfirmations) >= Math.max(10, Number(ev.minConfirmations) || 0) &&
      Array.isArray(ev.sweep?.txids) && ev.sweep.txids.length > 0 && ev.sweep.txids.every(hexTx) &&
      Date.parse(ev.burn?.completedAt) > Date.parse(ev.mint?.completedAt) &&
      Date.parse(ev.sweep?.sweptAt) >= Date.parse(ev.burn?.completedAt);
    return [ok ? "PASS" : "FAIL", ok
      ? `mint+burn+sweep verified; payout ${String(ev.burn.paymentTxid).slice(0, 12)}…`
      : "incomplete or unverified rehearsal evidence"];
  })());

  // No inferred approvals: these require independent records or future verifiers.
  for (const name of [
    "Late mint reveal", "Static kick and redemption", "Zero-inventory bid",
    "Production timing rehearsal", "Seven-day active oracle soak and reconciliation",
    "Real XMR settlement", "Raydium swaps and Jupiter routing",
    "Funded peg defense and independent keepers", "LP safety configuration and recovery",
    "Multisig and incident response", "Mainnet parameters and signed frontend",
    "Frozen regression suite and reproducible build", "Independent review",
  ]) add(name, "UNVERIFIED", "external evidence required");
  return { generatedAt: new Date().toISOString(), candidate, gates,
    verdict: gates.every(gate => gate.status === "PASS") ? "GO" : "NO-GO" };
}

if (require.main === module) {
  const result = report();
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Mainnet readiness: ${result.candidate.commit || "unknown commit"}`);
    for (const { name, status, detail } of result.gates) console.log(`${status.padEnd(11)} ${name}  ${detail}`);
    console.log(`Verdict: ${result.verdict}`);
  }
  if (result.verdict !== "GO") process.exitCode = 1;
}

module.exports = { frontendChecksums, report };
