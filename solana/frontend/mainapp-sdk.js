// Entry point for bundling the WrapSynth Solana client into the MAIN
// frontend (frontend/js/solana/sdk.js). web3.js/spl-token are exposed as
// namespaces (web3.*, splToken.*); client helpers are flat exports.

export * as web3 from '@solana/web3.js';
export * as splToken from '@solana/spl-token';
export { default as BN } from 'bn.js';
export * from './browserClient.js';
