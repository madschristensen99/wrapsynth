#!/usr/bin/env node
/**
 * Mine a CREATE2 salt for the wsXMR token vanity deployment.
 *
 * Usage: node scripts/mineVanitySalt.js <create2Deployer> <initCodeHash> [hexPrefix]
 * Prints the first decimal salt whose deployed address starts with the prefix
 * (default b00f), prefixed with `salt:` so forge ffi cannot misinterpret an
 * all-hex-looking decimal stdout string as hex bytes. The deploy script validates
 * the resulting address on-chain.
 */
const ethers = require('ethers');

const factory = (process.argv[2] || '').toLowerCase();
const initCodeHashInput = (process.argv[3] || '').toLowerCase();
const prefix = (process.argv[4] || 'b00f').toLowerCase().replace(/^0x/, '');
const maxIterations = Number(process.env.VANITY_MAX_ITERATIONS || 20000000);

if (!ethers.utils.isAddress(factory) || !/^0x[0-9a-f]{64}$/.test(initCodeHashInput)) {
  console.error('usage: mineVanitySalt.js <create2Deployer> <initCodeHash> [hexPrefix]');
  process.exit(2);
}
if (!/^[0-9a-f]{1,8}$/.test(prefix)) {
  console.error('prefix must be 1-8 hex characters');
  process.exit(2);
}

const initHash = initCodeHashInput.slice(2);
const factoryHex = factory.slice(2).padStart(40, '0');

for (let i = 0; i < maxIterations; i++) {
  const saltHex = i.toString(16).padStart(64, '0');
  const preimage = '0xff' + factoryHex + saltHex + initHash;
  const hash = ethers.utils.keccak256(preimage).slice(2);
  const addr = hash.slice(-40);
  if (addr.startsWith(prefix)) {
    process.stdout.write('salt:' + String(i) + '\n');
    process.exit(0);
  }
}

console.error(`no vanity salt found in ${maxIterations} iterations`);
process.exit(1);
