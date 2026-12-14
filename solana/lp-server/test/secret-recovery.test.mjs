import assert from 'assert';
import crypto from 'crypto';
import anchor from '@coral-xyz/anchor';
import { Keypair } from '@solana/web3.js';
import {
  anchorDiscriminator,
  extractSecretFromTx,
  recoverSecretFromTxHistory,
} from '../src/secretRecovery.js';

const programId = Keypair.generate().publicKey;
const otherProgramId = Keypair.generate().publicKey;
const pda = Keypair.generate().publicKey;

const secret = crypto.randomBytes(32);
const revealDisc = anchorDiscriminator('reveal_secret');
const slashDisc = anchorDiscriminator('claim_slashed_collateral');
const declineDisc = anchorDiscriminator('resolve_declined_proposal');

function makeCompiledIx(progIdx, disc, payload) {
  return {
    programIdIndex: progIdx,
    data: anchor.utils.bytes.bs58.encode(Buffer.concat([disc, payload])),
  };
}

// 1. Top-level reveal_secret extraction
{
  const tx = {
    meta: { err: null },
    transaction: {
      message: {
        staticAccountKeys: [pda, programId],
        compiledInstructions: [makeCompiledIx(1, revealDisc, secret)],
      },
    },
  };
  const found = extractSecretFromTx(tx, programId.toBase58(), [revealDisc]);
  assert(found && Buffer.from(found).equals(secret), 'must recover top-level reveal_secret');
}

// 2. Inner-instruction claim_slashed_collateral extraction (e.g. CPI wrapper)
{
  const tx = {
    meta: {
      err: null,
      innerInstructions: [
        { instructions: [makeCompiledIx(1, slashDisc, secret)] },
      ],
    },
    transaction: {
      message: {
        staticAccountKeys: [pda, programId],
        compiledInstructions: [],
      },
    },
  };
  const found = extractSecretFromTx(tx, programId.toBase58(), [slashDisc, declineDisc]);
  assert(found && Buffer.from(found).equals(secret), 'must recover inner-ix claim_slashed_collateral');
}

// 3. Rejects failed txs, wrong programId, and all-zero secrets
{
  const failedTx = {
    meta: { err: { InstructionError: [0, 'Custom'] } },
    transaction: {
      message: {
        staticAccountKeys: [pda, programId],
        compiledInstructions: [makeCompiledIx(1, revealDisc, secret)],
      },
    },
  };
  assert.strictEqual(extractSecretFromTx(failedTx, programId.toBase58(), [revealDisc]), null);

  const wrongProgTx = {
    meta: { err: null },
    transaction: {
      message: {
        staticAccountKeys: [pda, otherProgramId],
        compiledInstructions: [makeCompiledIx(1, revealDisc, secret)],
      },
    },
  };
  assert.strictEqual(extractSecretFromTx(wrongProgTx, programId.toBase58(), [revealDisc]), null);

  const zeroTx = {
    meta: { err: null },
    transaction: {
      message: {
        staticAccountKeys: [pda, programId],
        compiledInstructions: [makeCompiledIx(1, declineDisc, Buffer.alloc(32))],
      },
    },
  };
  assert.strictEqual(extractSecretFromTx(zeroTx, programId.toBase58(), [declineDisc]), null);
}

// 4. recoverSecretFromTxHistory skips errored sigs and returns matching secret + signature
{
  const fakeConn = {
    async getSignaturesForAddress() {
      return [
        { signature: 'sig-err', err: { Custom: 1 } },
        { signature: 'sig-close', err: null },
        { signature: 'sig-decline', err: null },
      ];
    },
    async getTransaction(sig) {
      if (sig === 'sig-close') {
        return {
          meta: { err: null },
          transaction: {
            message: {
              staticAccountKeys: [pda, programId],
              compiledInstructions: [makeCompiledIx(1, anchorDiscriminator('close_burn_request'), Buffer.alloc(0))],
            },
          },
        };
      }
      if (sig === 'sig-decline') {
        return {
          meta: { err: null },
          transaction: {
            message: {
              staticAccountKeys: [pda, programId],
              compiledInstructions: [makeCompiledIx(1, declineDisc, secret)],
            },
          },
        };
      }
      return null;
    },
  };

  const res = await recoverSecretFromTxHistory({
    connection: fakeConn,
    programId,
    pda,
    instructionNames: ['claim_slashed_collateral', 'resolve_declined_proposal'],
  });
  assert(res && res.signature === 'sig-decline' && Buffer.from(res.secret).equals(secret), 'must recover secret across tx history');
}

console.log('secret-recovery-ok');
