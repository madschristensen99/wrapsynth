/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/wrapsynth_vault_manager.json`.
 */
export type WrapsynthVaultManager = {
  "address": "monerozbuBBb9c5dQMQUmtSMBGzPuFPgErGwwVA5vNc",
  "metadata": {
    "name": "wrapsynthVaultManager",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "WrapSynth Vault Manager - Solana port of VaultManager.sol"
  },
  "instructions": [
    {
      "name": "abandonKeyProvidedMint",
      "discriminator": [
        126,
        73,
        203,
        249,
        82,
        23,
        51,
        97
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              },
              {
                "kind": "account",
                "path": "mint_request.request_id",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "lpReturns",
          "docs": [
            "Pre-existing PendingReturns for vault LP."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "lpSecret",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "abandonProposedBurn",
      "discriminator": [
        126,
        241,
        188,
        48,
        240,
        98,
        145,
        149
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "abortBurn",
      "discriminator": [
        42,
        251,
        42,
        181,
        42,
        89,
        207,
        8
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "userWsxmrAta",
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "acceptAuthority",
      "discriminator": [
        107,
        86,
        198,
        91,
        33,
        12,
        107,
        160
      ],
      "accounts": [
        {
          "name": "newAuthority",
          "writable": true,
          "signer": true
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "backstopVault",
      "docs": [
        "A healthy LP assumes the debt and collateral of a frozen vault.",
        "(EVM backstopVault parity.)"
      ],
      "discriminator": [
        24,
        140,
        147,
        86,
        8,
        128,
        184,
        75
      ],
      "accounts": [
        {
          "name": "newLp",
          "writable": true,
          "signer": true
        },
        {
          "name": "oldVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "old_vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "newVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "newLp"
              }
            ]
          }
        },
        {
          "name": "auction",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "oldVault"
              }
            ]
          }
        },
        {
          "name": "bondEscrow",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110,
                  95,
                  98,
                  111,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "oldVault"
              }
            ]
          }
        },
        {
          "name": "kickerCollateralAta",
          "writable": true,
          "optional": true
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "oldVaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "oldVault"
              }
            ]
          }
        },
        {
          "name": "newVaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "newVault"
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "batchSetMinterWhitelist",
      "discriminator": [
        63,
        118,
        158,
        211,
        114,
        216,
        51,
        108
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "minters",
          "type": {
            "vec": "pubkey"
          }
        },
        {
          "name": "whitelisted",
          "type": "bool"
        }
      ]
    },
    {
      "name": "bid",
      "docs": [
        "Bid — burn the vault's FULL actual debt in wsXMR for X(t)% of the",
        "offered collateral. Whole-debt bids only. (EVM bid parity.)"
      ],
      "discriminator": [
        199,
        56,
        85,
        38,
        146,
        243,
        37,
        158
      ],
      "accounts": [
        {
          "name": "bidder",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "auction",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "bidderCollateralAta",
          "writable": true
        },
        {
          "name": "kickerPendingReturns",
          "docs": [
            "Kicker's PendingReturns PDA — created at kick time, so always present.",
            "Receives the bond refund (and chip on bid settlement) so a closed kicker",
            "WSOL ATA can never block liquidation or zero-debt resolution (M5)."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "auction.kicker",
                "account": "auction"
              }
            ]
          }
        },
        {
          "name": "programCollateralPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "bondEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110,
                  95,
                  98,
                  111,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "bidderWsxmrAta",
          "writable": true
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        }
      ],
      "args": []
    },
    {
      "name": "buildProfile",
      "discriminator": [
        7,
        162,
        165,
        198,
        24,
        11,
        60,
        248
      ],
      "accounts": [
        {
          "name": "payer",
          "docs": [
            "The instruction is read-only but still requires a transaction fee payer;",
            "keeping one signer makes it callable before GlobalState exists."
          ],
          "signer": true
        }
      ],
      "args": [],
      "returns": "u8"
    },
    {
      "name": "cancelCoLpRequest",
      "docs": [
        "Cancel an unfulfilled request and refund escrowed wsXMR."
      ],
      "discriminator": [
        27,
        3,
        212,
        166,
        103,
        51,
        185,
        169
      ],
      "accounts": [
        {
          "name": "caller",
          "signer": true
        },
        {
          "name": "vault",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "coLpRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  95,
                  108,
                  112,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "co_lp_request.user",
                "account": "coLpRequest"
              },
              {
                "kind": "account",
                "path": "co_lp_request.request_id",
                "account": "coLpRequest"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "wsxmrMint"
        },
        {
          "name": "userWsxmrAta",
          "writable": true
        },
        {
          "name": "colpRequestEscrow",
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        }
      ],
      "args": []
    },
    {
      "name": "cancelMint",
      "discriminator": [
        61,
        87,
        130,
        22,
        64,
        57,
        137,
        57
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              },
              {
                "kind": "account",
                "path": "mint_request.request_id",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "initiatorReturns",
          "docs": [
            "Pre-existing PendingReturns for mint initiator (SOL refund + collateral slash)."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "recipientWsxmrAta",
          "writable": true
        },
        {
          "name": "lpWsxmrAta",
          "writable": true
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "claimGriefingDeposit",
      "discriminator": [
        217,
        250,
        223,
        96,
        239,
        197,
        165,
        147
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              },
              {
                "kind": "account",
                "path": "mint_request.request_id",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "lpReturns",
          "docs": [
            "Pre-existing PendingReturns for vault LP."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "lpSecret",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "claimSlashedCollateral",
      "discriminator": [
        201,
        11,
        233,
        168,
        153,
        45,
        88,
        181
      ],
      "accounts": [
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "vaultLp"
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vaultLp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "userPendingReturns",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "user"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "userSecret",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "confirmMoneroLock",
      "discriminator": [
        39,
        152,
        65,
        15,
        181,
        0,
        117,
        242
      ],
      "accounts": [
        {
          "name": "user",
          "signer": true
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "createVault",
      "discriminator": [
        29,
        237,
        247,
        208,
        193,
        82,
        54,
        135
      ],
      "accounts": [
        {
          "name": "lp",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "vaultAllowlistEntry",
          "docs": [
            "Governance allowlist entry for this LP. Pass null only when the global",
            "allowlist is disabled; the handler performs full PDA/owner validation."
          ],
          "optional": true
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "deactivateVault",
      "discriminator": [
        152,
        132,
        22,
        236,
        200,
        128,
        124,
        174
      ],
      "accounts": [
        {
          "name": "lp",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "depositCollateral",
      "discriminator": [
        156,
        131,
        142,
        116,
        146,
        247,
        162,
        120
      ],
      "accounts": [
        {
          "name": "lp",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "lpCollateralAta",
          "writable": true
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "auction",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "bondEscrow",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110,
                  95,
                  98,
                  111,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "kickerPendingReturns",
          "docs": [
            "Kicker's PendingReturns PDA — mandatory on a grace cure (M5): the bond",
            "refund is unconditional and cannot be starved by omitting the account."
          ],
          "writable": true,
          "optional": true
        },
        {
          "name": "programCollateralPool",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "expireAbandonedBurn",
      "docs": [
        "Permissionless expiry of an abandoned burn claim. Once the user claim",
        "window has elapsed, the supply burned at request time is matched by",
        "extinguishing the same amount of vault debt instead of leaving permanent",
        "unburnable debt in the system."
      ],
      "discriminator": [
        34,
        207,
        86,
        10,
        180,
        199,
        78,
        152
      ],
      "accounts": [
        {
          "name": "caller",
          "docs": [
            "Permissionless finalizer caller; pays only transaction fees."
          ],
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "expireSlashClaim",
      "docs": [
        "Permissionless: return a long-unclaimed slash claim to the vault."
      ],
      "discriminator": [
        200,
        169,
        214,
        157,
        219,
        135,
        15,
        213
      ],
      "accounts": [
        {
          "name": "caller",
          "docs": [
            "Permissionless: pays only transaction fees."
          ],
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "finalizeBurn",
      "discriminator": [
        214,
        238,
        193,
        136,
        253,
        151,
        249,
        13
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vaultLp"
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vaultLp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "userPendingReturns",
          "docs": [
            "Burn user's PendingReturns. init_if_needed plus in-handler owner/bump",
            "validation keeps legacy in-flight burns settleable and repairs ownerless shells."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "secret",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "finalizeMint",
      "discriminator": [
        77,
        12,
        218,
        47,
        57,
        4,
        38,
        239
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              },
              {
                "kind": "account",
                "path": "mint_request.request_id",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "recipientWsxmrAta",
          "writable": true
        },
        {
          "name": "lpWsxmrAta",
          "writable": true
        },
        {
          "name": "pendingReturns",
          "docs": [
            "Pre-existing PendingReturns for mint initiator. Created via initialize_pending_returns."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "forceSettleBurn",
      "discriminator": [
        164,
        19,
        246,
        100,
        252,
        209,
        204,
        65
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "userPendingReturns",
          "docs": [
            "Burn user's PendingReturns. init_if_needed plus in-handler owner/bump",
            "validation keeps legacy in-flight burns settleable and repairs ownerless shells."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "fulfillCoLp",
      "docs": [
        "LP fulfills an escrowed co-LP request at exact pool proportionality."
      ],
      "discriminator": [
        11,
        190,
        227,
        55,
        113,
        38,
        223,
        22
      ],
      "accounts": [
        {
          "name": "lp",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "coLpRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  95,
                  108,
                  112,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "co_lp_request.user",
                "account": "coLpRequest"
              },
              {
                "kind": "account",
                "path": "co_lp_request.request_id",
                "account": "coLpRequest"
              }
            ]
          }
        },
        {
          "name": "coLpPosition",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  95,
                  108,
                  112,
                  95,
                  112,
                  111,
                  115,
                  105,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              },
              {
                "kind": "account",
                "path": "co_lp_request.user",
                "account": "coLpRequest"
              },
              {
                "kind": "account",
                "path": "co_lp_request.position_nonce",
                "account": "coLpRequest"
              }
            ]
          }
        },
        {
          "name": "collateralMint",
          "writable": true
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "marketCollateralVault",
          "writable": true
        },
        {
          "name": "marketWsxmrVault",
          "writable": true
        },
        {
          "name": "colpRequestEscrow",
          "writable": true
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "collateralAmount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "initialize",
      "discriminator": [
        175,
        175,
        109,
        31,
        13,
        152,
        155,
        237
      ],
      "accounts": [
        {
          "name": "authority",
          "writable": true,
          "signer": true
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "docs": [
            "wsXMR Token-2022 mint PDA, manually allocated/initialized in the handler."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  119,
                  115,
                  120,
                  109,
                  114,
                  95,
                  109,
                  105,
                  110,
                  116
                ]
              }
            ]
          }
        },
        {
          "name": "collateralMint",
          "docs": [
            "Existing collateral mint (canonical 9-decimal WSOL in beta). Not created by the program: devnet",
            "uses a labelled substitute minted by the deployment script."
          ]
        },
        {
          "name": "programCollateralVault",
          "docs": [
            "Program collateral pool backing pending collateral returns."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "solEscrow",
          "docs": [
            "Canonical zero-data SOL escrow PDA for griefing deposits. Pre-funded to",
            "rent exemption in the handler so partial withdrawal remainders can never",
            "leave the account in the non-rent-exempt (0, floor) lamport range."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  111,
                  108,
                  95,
                  101,
                  115,
                  99,
                  114,
                  111,
                  119
                ]
              }
            ]
          }
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "programData",
          "docs": [
            "validates its PDA, owner, and upgrade-authority record before accepting",
            "initialize, which is what prevents deployment front-running."
          ]
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        },
        {
          "name": "rent",
          "address": "SysvarRent111111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "initializeMarket",
      "docs": [
        "Create the program-owned wsXMR/collateral market and risk oracle."
      ],
      "discriminator": [
        35,
        35,
        189,
        193,
        155,
        48,
        170,
        203
      ],
      "accounts": [
        {
          "name": "authority",
          "writable": true,
          "signer": true
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "wsxmrMint"
        },
        {
          "name": "marketCollateralVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              }
            ]
          }
        },
        {
          "name": "marketWsxmrVault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  119,
                  115,
                  120,
                  109,
                  114,
                  95,
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              }
            ]
          }
        },
        {
          "name": "colpRequestEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  95,
                  108,
                  112,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116,
                  95,
                  101,
                  115,
                  99,
                  114,
                  111,
                  119
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "shortWindow",
          "type": "u32"
        },
        {
          "name": "mediumWindow",
          "type": "u32"
        },
        {
          "name": "longWindow",
          "type": "u32"
        },
        {
          "name": "minLiquidity",
          "type": "u128"
        },
        {
          "name": "minDepthValue",
          "type": "u64"
        }
      ]
    },
    {
      "name": "initializePendingReturns",
      "discriminator": [
        77,
        175,
        235,
        181,
        231,
        87,
        166,
        117
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true
        },
        {
          "name": "pendingReturns",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "owner"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "initiateMint",
      "discriminator": [
        198,
        6,
        136,
        107,
        232,
        232,
        179,
        158
      ],
      "accounts": [
        {
          "name": "initiator",
          "writable": true,
          "signer": true
        },
        {
          "name": "recipient"
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "initiator"
              },
              {
                "kind": "arg",
                "path": "requestId"
              }
            ]
          }
        },
        {
          "name": "griefingEscrow",
          "docs": [
            "Canonical program-controlled SOL escrow account for griefing deposits."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  111,
                  108,
                  95,
                  101,
                  115,
                  99,
                  114,
                  111,
                  119
                ]
              }
            ]
          }
        },
        {
          "name": "initiatorPendingReturns",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "initiator"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "xmrAmount",
          "type": "u64"
        },
        {
          "name": "claimCommitment",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "userPublicKey",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "requestId",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "maxFeeBps",
          "type": "u16"
        },
        {
          "name": "maxGriefingDeposit",
          "type": "u64"
        }
      ]
    },
    {
      "name": "kick",
      "docs": [
        "Kick a vault — post a bond and open the grace window. Permissionless,",
        "but objectively coverage-gated: healthy vaults cannot be kicked."
      ],
      "discriminator": [
        184,
        92,
        149,
        185,
        62,
        150,
        19,
        210
      ],
      "accounts": [
        {
          "name": "kicker",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "auction",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "kickerCollateralAta",
          "writable": true
        },
        {
          "name": "bondEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110,
                  95,
                  98,
                  111,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "kickerPendingReturns",
          "docs": [
            "Kicker's PendingReturns PDA, created at kick time so the grace-cure bond",
            "refund (M5) is always payable — it can never be missing or closed."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "kicker"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "openAuction",
      "docs": [
        "Open the auction — permissionless, idempotent. Requires all in-flight",
        "burns resolved and co-LP positions unwound; snapshots the offered",
        "collateral and bumps both nonces."
      ],
      "discriminator": [
        48,
        60,
        204,
        12,
        175,
        130,
        173,
        33
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "auction",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "parkExpiredCommit",
      "docs": [
        "Permissionless: free the slot of a committed burn whose LP never revealed,",
        "keeping the requester's par claim reserved."
      ],
      "discriminator": [
        59,
        22,
        207,
        118,
        199,
        222,
        209,
        237
      ],
      "accounts": [
        {
          "name": "caller",
          "docs": [
            "Permissionless: pays only transaction fees."
          ],
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "proposeHash",
      "discriminator": [
        45,
        6,
        224,
        60,
        98,
        64,
        142,
        49
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "secretHash",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "lpPublicSpendKey",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "provideLpKey",
      "discriminator": [
        160,
        213,
        144,
        181,
        224,
        59,
        53,
        148
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              },
              {
                "kind": "account",
                "path": "mint_request.request_id",
                "account": "mintRequest"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "lpPublicSpendKey",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "lpPublicViewKey",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "lpCommitment",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "reactivateVault",
      "discriminator": [
        245,
        50,
        143,
        70,
        114,
        220,
        25,
        251
      ],
      "accounts": [
        {
          "name": "lp",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "vaultAllowlistEntry",
          "docs": [
            "Governance allowlist entry for this LP. Pass null only when the global",
            "allowlist is disabled; the handler performs full PDA/owner validation."
          ],
          "optional": true
        }
      ],
      "args": []
    },
    {
      "name": "reauction",
      "docs": [
        "Retry liquidation on a frozen vault — exactly once. (EVM reauction parity.)"
      ],
      "discriminator": [
        13,
        80,
        51,
        65,
        80,
        213,
        18,
        101
      ],
      "accounts": [
        {
          "name": "kicker",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "auction",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "kickerCollateralAta",
          "writable": true
        },
        {
          "name": "bondEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110,
                  95,
                  98,
                  111,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "kickerPendingReturns",
          "docs": [
            "Kicker's PendingReturns PDA, created at kick time so the grace-cure bond",
            "refund (M5) is always payable — it can never be missing or closed."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "kicker"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "reclaimParkedDeposit",
      "discriminator": [
        125,
        53,
        47,
        58,
        183,
        17,
        36,
        165
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              },
              {
                "kind": "account",
                "path": "mint_request.request_id",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "initiatorReturns",
          "docs": [
            "Pre-existing PendingReturns for mint initiator (collateral slash + SOL refund)."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "reconcileGlobalDebt",
      "discriminator": [
        217,
        34,
        41,
        18,
        221,
        74,
        151,
        218
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "redeemPar",
      "discriminator": [
        182,
        35,
        82,
        84,
        151,
        247,
        174,
        63
      ],
      "accounts": [
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "auction",
          "docs": [
            "Auction PDA — required whenever the vault has an active kick so the",
            "offering can be shrunk 1:1 with every post-open redemption (N2)."
          ],
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "userWsxmrAta",
          "writable": true
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "userCollateralAta",
          "writable": true
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        }
      ],
      "args": [
        {
          "name": "wsxmrAmount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "repayDebt",
      "docs": [
        "Burn wsXMR to reduce vault debt. In the kick grace window any amount",
        "cancels the kick; after grace only a full repay cancels the auction.",
        "(EVM repayDebt parity — replaces the mint-for-redemption hack.)"
      ],
      "discriminator": [
        79,
        200,
        30,
        15,
        252,
        22,
        162,
        8
      ],
      "accounts": [
        {
          "name": "lp",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "lpWsxmrAta",
          "writable": true
        },
        {
          "name": "auction",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "bondEscrow",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110,
                  95,
                  98,
                  111,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "kickerPendingReturns",
          "docs": [
            "Kicker's PendingReturns PDA — mandatory on a grace cure (M5): the bond",
            "refund is unconditional and cannot be starved by omitting the account."
          ],
          "writable": true,
          "optional": true
        },
        {
          "name": "programCollateralPool",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "optional": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralMint",
          "optional": true
        },
        {
          "name": "collateralTokenProgram",
          "optional": true,
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        }
      ],
      "args": [
        {
          "name": "wsxmrAmount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "requestBurn",
      "discriminator": [
        222,
        82,
        224,
        225,
        201,
        96,
        24,
        213
      ],
      "accounts": [
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "user"
              },
              {
                "kind": "arg",
                "path": "requestId"
              }
            ]
          }
        },
        {
          "name": "userPendingReturns",
          "docs": [
            "Burner's PendingReturns PDA. It is created/repaired in the same transaction",
            "so no burn can later strand settlement proceeds behind a missing account."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "user"
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "userWsxmrAta",
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "wsxmrAmount",
          "type": "u64"
        },
        {
          "name": "claimCommitment",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "userPublicKey",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "userViewKey",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "requestId",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        },
        {
          "name": "minBurnRewardBps",
          "type": "u16"
        }
      ]
    },
    {
      "name": "requestCoLp",
      "docs": [
        "Third-party user escrows wsXMR on-chain for LP fulfillment."
      ],
      "discriminator": [
        174,
        117,
        74,
        26,
        5,
        143,
        22,
        38
      ],
      "accounts": [
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "coLpRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  95,
                  108,
                  112,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "user"
              },
              {
                "kind": "arg",
                "path": "requestId"
              }
            ]
          }
        },
        {
          "name": "wsxmrMint"
        },
        {
          "name": "userWsxmrAta",
          "writable": true
        },
        {
          "name": "colpRequestEscrow",
          "writable": true
        },
        {
          "name": "marketCollateralVault"
        },
        {
          "name": "marketWsxmrVault"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "wsxmrAmount",
          "type": "u64"
        },
        {
          "name": "minCollateralAmount",
          "type": "u64"
        },
        {
          "name": "deadline",
          "type": "i64"
        },
        {
          "name": "requestId",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "resolveBurnForAuction",
      "docs": [
        "Resolve a single active burn on a kicked vault — permissionless,",
        "callable once the grace window has elapsed. Call once per active burn",
        "before open_auction."
      ],
      "discriminator": [
        201,
        101,
        182,
        29,
        170,
        41,
        63,
        254
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "auction",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "userPendingReturns",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "userWsxmrAta",
          "writable": true
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "resolveDeclinedProposal",
      "discriminator": [
        22,
        90,
        112,
        173,
        227,
        128,
        118,
        7
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "userWsxmrAta",
          "writable": true
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "userSecret",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "resolveKick",
      "docs": [
        "Resolve a no-bid auction — freeze the vault. Inconclusive auctions",
        "forfeit the bond to vault equity; zero-debt resolutions refund it as a cure."
      ],
      "discriminator": [
        27,
        25,
        63,
        192,
        127,
        73,
        18,
        103
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "auction",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "bondEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  97,
                  117,
                  99,
                  116,
                  105,
                  111,
                  110,
                  95,
                  98,
                  111,
                  110,
                  100
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "kickerPendingReturns",
          "docs": [
            "Kicker's PendingReturns PDA — created at kick time, so always present.",
            "Receives the bond refund when the kick cancels because debt hit zero",
            "before the auction concluded (M5). The freeze path still forfeits."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "auction.kicker",
                "account": "auction"
              }
            ]
          }
        },
        {
          "name": "programCollateralPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        }
      ],
      "args": []
    },
    {
      "name": "revealBurnSecret",
      "discriminator": [
        119,
        200,
        232,
        221,
        74,
        199,
        52,
        18
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "secret",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "revealSecret",
      "discriminator": [
        126,
        156,
        142,
        60,
        92,
        135,
        177,
        144
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              },
              {
                "kind": "account",
                "path": "mint_request.request_id",
                "account": "mintRequest"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "secret",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "setBootstrapDebtCaps",
      "discriminator": [
        234,
        21,
        111,
        70,
        122,
        35,
        144,
        15
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "globalCap",
          "type": "u64"
        },
        {
          "name": "vaultCap",
          "type": "u64"
        }
      ]
    },
    {
      "name": "setBurnTimeout",
      "discriminator": [
        147,
        112,
        29,
        38,
        104,
        223,
        169,
        84
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "seconds",
          "type": "i64"
        }
      ]
    },
    {
      "name": "setMarketFloors",
      "docs": [
        "Ratchet-only oracle security floor governance — see co_lp::set_market_floors."
      ],
      "discriminator": [
        190,
        203,
        116,
        233,
        115,
        86,
        14,
        33
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "minLiquidity",
          "type": "u128"
        },
        {
          "name": "minDepthValue",
          "type": "u64"
        }
      ]
    },
    {
      "name": "setMaxCoLpRange",
      "docs": [
        "Legacy LP range preference, retained for compatibility; native positions are full-range."
      ],
      "discriminator": [
        50,
        5,
        149,
        213,
        22,
        184,
        136,
        177
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "bps",
          "type": "u16"
        }
      ]
    },
    {
      "name": "setMaxMintWsxmr",
      "docs": [
        "LP-declared absolute mint cap in wsXMR units (0 = uncapped).",
        "(EVM setMaxMintWsxmr parity — replaces the price-relative max_mint_bps.)"
      ],
      "discriminator": [
        204,
        34,
        228,
        127,
        186,
        167,
        74,
        46
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "maxWsxmr",
          "type": "u64"
        }
      ]
    },
    {
      "name": "setMinBurnAmount",
      "discriminator": [
        88,
        59,
        48,
        178,
        80,
        23,
        100,
        218
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "minAmount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "setMintGriefingDeposit",
      "discriminator": [
        65,
        157,
        253,
        230,
        59,
        150,
        28,
        102
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "deposit",
          "type": "u64"
        }
      ]
    },
    {
      "name": "setMintReady",
      "discriminator": [
        109,
        66,
        111,
        178,
        198,
        143,
        235,
        173
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              },
              {
                "kind": "account",
                "path": "mint_request.request_id",
                "account": "mintRequest"
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "setMintTimeout",
      "discriminator": [
        244,
        81,
        151,
        11,
        220,
        66,
        153,
        116
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "seconds",
          "type": "i64"
        }
      ]
    },
    {
      "name": "setMinterWhitelist",
      "discriminator": [
        194,
        112,
        167,
        67,
        242,
        7,
        54,
        102
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "minter",
          "type": "pubkey"
        },
        {
          "name": "whitelisted",
          "type": "bool"
        }
      ]
    },
    {
      "name": "setOracleEnabled",
      "docs": [
        "Authority gate for endogenous oracle activation."
      ],
      "discriminator": [
        228,
        68,
        123,
        251,
        66,
        79,
        128,
        247
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "enabled",
          "type": "bool"
        }
      ]
    },
    {
      "name": "setThreshold",
      "docs": [
        "LP-declared collateral threshold: lamports per 1e8 wsXMR. Governs mint",
        "capacity, vault coverage, and par settlement (EVM setThreshold parity)."
      ],
      "discriminator": [
        155,
        53,
        245,
        104,
        116,
        169,
        239,
        167
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "threshold",
          "type": "u128"
        }
      ]
    },
    {
      "name": "setVaultAllowlist",
      "discriminator": [
        167,
        50,
        18,
        29,
        217,
        8,
        213,
        197
      ],
      "accounts": [
        {
          "name": "authority",
          "writable": true,
          "signer": true
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "vaultAllowlistEntry",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  97,
                  108,
                  108,
                  111,
                  119,
                  108,
                  105,
                  115,
                  116
                ]
              },
              {
                "kind": "arg",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "lp",
          "type": "pubkey"
        },
        {
          "name": "allowed",
          "type": "bool"
        }
      ]
    },
    {
      "name": "setVaultAllowlistEnabled",
      "discriminator": [
        24,
        172,
        255,
        239,
        49,
        9,
        231,
        14
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "enabled",
          "type": "bool"
        }
      ]
    },
    {
      "name": "setVaultMarketMetrics",
      "discriminator": [
        149,
        233,
        151,
        73,
        97,
        154,
        111,
        224
      ],
      "accounts": [
        {
          "name": "lp",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "mintFeeBps",
          "type": "u16"
        },
        {
          "name": "burnRewardBps",
          "type": "u16"
        }
      ]
    },
    {
      "name": "settleBurn",
      "discriminator": [
        12,
        139,
        212,
        132,
        234,
        51,
        0,
        8
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vaultLp"
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vaultLp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "userPendingReturns",
          "docs": [
            "Burn user's PendingReturns. init_if_needed plus in-handler owner/bump",
            "validation keeps legacy in-flight burns settleable and repairs ownerless shells."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "settleDeclinedAtMarket",
      "docs": [
        "After an unconfirmed proposal expires, the requester may take collateral at the",
        "AMM price instead of wsXMR, so an LP cannot block redemption by never paying."
      ],
      "discriminator": [
        147,
        248,
        59,
        175,
        139,
        29,
        209,
        42
      ],
      "accounts": [
        {
          "name": "user",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "burnRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  117,
                  114,
                  110,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              },
              {
                "kind": "account",
                "path": "burn_request.request_id",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "userPendingReturns",
          "docs": [
            "Burn user's PendingReturns. init_if_needed plus in-handler owner/bump",
            "validation keeps legacy in-flight burns settleable and repairs ownerless shells."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "burn_request.user",
                "account": "burnRequest"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "userSecret",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "swap",
      "docs": [
        "Exact-in swap in the endogenous market."
      ],
      "discriminator": [
        248,
        198,
        158,
        145,
        225,
        117,
        135,
        200
      ],
      "accounts": [
        {
          "name": "user",
          "signer": true
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralMint",
          "writable": true
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "marketCollateralVault",
          "writable": true
        },
        {
          "name": "marketWsxmrVault",
          "writable": true
        },
        {
          "name": "userCollateralAta",
          "writable": true
        },
        {
          "name": "userWsxmrAta",
          "writable": true
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        }
      ],
      "args": [
        {
          "name": "collateralIn",
          "type": "bool"
        },
        {
          "name": "amountIn",
          "type": "u64"
        },
        {
          "name": "minOut",
          "type": "u64"
        }
      ]
    },
    {
      "name": "sweepUnclaimedExpiredMint",
      "discriminator": [
        175,
        118,
        222,
        107,
        184,
        44,
        31,
        1
      ],
      "accounts": [
        {
          "name": "caller",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "mintRequest",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  105,
                  110,
                  116,
                  95,
                  114,
                  101,
                  113,
                  117,
                  101,
                  115,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              },
              {
                "kind": "account",
                "path": "mint_request.request_id",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "initiatorReturns",
          "docs": [
            "Pre-existing PendingReturns for mint initiator (collateral slash + SOL refund)."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "mint_request.initiator",
                "account": "mintRequest"
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "transferAuthority",
      "discriminator": [
        48,
        169,
        76,
        72,
        229,
        180,
        55,
        161
      ],
      "accounts": [
        {
          "name": "authority",
          "signer": true
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "newAuthority",
          "type": "pubkey"
        }
      ]
    },
    {
      "name": "unwindCoLp",
      "docs": [
        "Close a co-LP position; permissionless while the vault is kicked."
      ],
      "discriminator": [
        198,
        5,
        47,
        9,
        143,
        104,
        38,
        165
      ],
      "accounts": [
        {
          "name": "caller",
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "vault.lp_address",
                "account": "vault"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "coLpPosition",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  95,
                  108,
                  112,
                  95,
                  112,
                  111,
                  115,
                  105,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "co_lp_position.vault",
                "account": "coLpPosition"
              },
              {
                "kind": "account",
                "path": "co_lp_position.user",
                "account": "coLpPosition"
              },
              {
                "kind": "account",
                "path": "co_lp_position.nonce",
                "account": "coLpPosition"
              }
            ]
          }
        },
        {
          "name": "collateralMint",
          "writable": true
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "marketCollateralVault",
          "writable": true
        },
        {
          "name": "marketWsxmrVault",
          "writable": true
        },
        {
          "name": "userCollateralAta",
          "writable": true
        },
        {
          "name": "userWsxmrAta",
          "writable": true
        },
        {
          "name": "lpWsxmrAta",
          "docs": [
            "LP-owned wsXMR account used only when the vault's share exceeds its",
            "outstanding debt. Optional for direct LP positions, where user_wsxmr_ata",
            "is already LP-owned; required for external-user positions with excess."
          ],
          "writable": true,
          "optional": true
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        }
      ],
      "args": []
    },
    {
      "name": "userOpenCoLp",
      "docs": [
        "LP-only direct co-LP bootstrap/open."
      ],
      "discriminator": [
        136,
        164,
        114,
        237,
        179,
        193,
        71,
        131
      ],
      "accounts": [
        {
          "name": "lp",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "coLpPosition",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  95,
                  108,
                  112,
                  95,
                  112,
                  111,
                  115,
                  105,
                  116,
                  105,
                  111,
                  110
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              },
              {
                "kind": "account",
                "path": "lp"
              },
              {
                "kind": "arg",
                "path": "nonce"
              }
            ]
          }
        },
        {
          "name": "collateralMint",
          "writable": true
        },
        {
          "name": "wsxmrMint",
          "writable": true
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "marketCollateralVault",
          "writable": true
        },
        {
          "name": "marketWsxmrVault",
          "writable": true
        },
        {
          "name": "lpWsxmrAta",
          "writable": true
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "tokenProgram",
          "address": "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "wsxmrAmount",
          "type": "u64"
        },
        {
          "name": "collateralAmount",
          "type": "u64"
        },
        {
          "name": "nonce",
          "type": "u64"
        }
      ]
    },
    {
      "name": "withdrawCollateral",
      "discriminator": [
        115,
        135,
        168,
        106,
        139,
        214,
        138,
        150
      ],
      "accounts": [
        {
          "name": "lp",
          "writable": true,
          "signer": true
        },
        {
          "name": "vault",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "lp"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "marketPool",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  109,
                  97,
                  114,
                  107,
                  101,
                  116,
                  95,
                  112,
                  111,
                  111,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "lpCollateralAta",
          "writable": true
        },
        {
          "name": "vaultCollateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  118,
                  97,
                  117,
                  108,
                  116,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              },
              {
                "kind": "account",
                "path": "vault"
              }
            ]
          }
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        }
      ],
      "args": [
        {
          "name": "amount",
          "type": "u64"
        }
      ]
    },
    {
      "name": "withdrawCollateralReturns",
      "discriminator": [
        97,
        12,
        150,
        237,
        16,
        150,
        252,
        254
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true
        },
        {
          "name": "pendingReturns",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "owner"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "collateralMint"
        },
        {
          "name": "collateralEscrow",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  114,
                  111,
                  103,
                  114,
                  97,
                  109,
                  95,
                  99,
                  111,
                  108,
                  108,
                  97,
                  116,
                  101,
                  114,
                  97,
                  108
                ]
              }
            ]
          }
        },
        {
          "name": "ownerCollateralAta",
          "writable": true
        },
        {
          "name": "collateralTokenProgram",
          "address": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "withdrawSolReturns",
      "discriminator": [
        164,
        179,
        69,
        189,
        226,
        88,
        188,
        16
      ],
      "accounts": [
        {
          "name": "owner",
          "writable": true,
          "signer": true
        },
        {
          "name": "pendingReturns",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  112,
                  101,
                  110,
                  100,
                  105,
                  110,
                  103,
                  95,
                  114,
                  101,
                  116,
                  117,
                  114,
                  110,
                  115
                ]
              },
              {
                "kind": "account",
                "path": "owner"
              }
            ]
          }
        },
        {
          "name": "globalState",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  103,
                  108,
                  111,
                  98,
                  97,
                  108,
                  95,
                  115,
                  116,
                  97,
                  116,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "solEscrow",
          "docs": [
            "Program-owned SOL escrow account holding griefing deposits"
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  115,
                  111,
                  108,
                  95,
                  101,
                  115,
                  99,
                  114,
                  111,
                  119
                ]
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    }
  ],
  "accounts": [
    {
      "name": "auction",
      "discriminator": [
        218,
        94,
        247,
        242,
        126,
        233,
        131,
        81
      ]
    },
    {
      "name": "burnRequest",
      "discriminator": [
        192,
        96,
        174,
        201,
        165,
        92,
        135,
        80
      ]
    },
    {
      "name": "coLpPosition",
      "discriminator": [
        107,
        75,
        56,
        133,
        93,
        159,
        197,
        5
      ]
    },
    {
      "name": "coLpRequest",
      "discriminator": [
        10,
        119,
        219,
        8,
        159,
        234,
        73,
        24
      ]
    },
    {
      "name": "globalState",
      "discriminator": [
        163,
        46,
        74,
        168,
        216,
        123,
        133,
        98
      ]
    },
    {
      "name": "marketPool",
      "discriminator": [
        180,
        105,
        154,
        232,
        165,
        224,
        174,
        203
      ]
    },
    {
      "name": "mintRequest",
      "discriminator": [
        60,
        88,
        16,
        213,
        180,
        138,
        14,
        225
      ]
    },
    {
      "name": "pendingReturns",
      "discriminator": [
        224,
        157,
        179,
        244,
        202,
        0,
        220,
        20
      ]
    },
    {
      "name": "vault",
      "discriminator": [
        211,
        8,
        232,
        43,
        2,
        152,
        117,
        119
      ]
    },
    {
      "name": "vaultAllowlistEntry",
      "discriminator": [
        70,
        147,
        5,
        60,
        149,
        163,
        33,
        230
      ]
    }
  ],
  "events": [
    {
      "name": "burnLifecycleEvent",
      "discriminator": [
        212,
        218,
        204,
        174,
        88,
        97,
        230,
        61
      ]
    },
    {
      "name": "mintLifecycleEvent",
      "discriminator": [
        190,
        113,
        124,
        18,
        107,
        81,
        76,
        96
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "zeroAddress",
      "msg": "Zero address provided"
    },
    {
      "code": 6001,
      "name": "zeroAmount",
      "msg": "Zero amount provided"
    },
    {
      "code": 6002,
      "name": "vaultAlreadyExists",
      "msg": "Vault already exists"
    },
    {
      "code": 6003,
      "name": "vaultDoesNotExist",
      "msg": "Vault does not exist"
    },
    {
      "code": 6004,
      "name": "vaultNotActive",
      "msg": "Vault not active"
    },
    {
      "code": 6005,
      "name": "insufficientCollateral",
      "msg": "Insufficient collateral"
    },
    {
      "code": 6006,
      "name": "exceedsMaxMargin",
      "msg": "Fee or reward exceeds maximum"
    },
    {
      "code": 6007,
      "name": "invalidMintRequest",
      "msg": "Invalid mint request"
    },
    {
      "code": 6008,
      "name": "invalidBurnRequest",
      "msg": "Invalid burn request"
    },
    {
      "code": 6009,
      "name": "mintAlreadyExists",
      "msg": "Mint request already exists"
    },
    {
      "code": 6010,
      "name": "burnAlreadyExists",
      "msg": "Burn request already exists"
    },
    {
      "code": 6011,
      "name": "invalidSecret",
      "msg": "Invalid secret"
    },
    {
      "code": 6012,
      "name": "invalidUserSecret",
      "msg": "Invalid user secret"
    },
    {
      "code": 6013,
      "name": "burnExceedsVaultDebt",
      "msg": "Burn exceeds vault debt"
    },
    {
      "code": 6014,
      "name": "invalidCommitment",
      "msg": "Invalid commitment"
    },
    {
      "code": 6015,
      "name": "pendingMintLock",
      "msg": "Pending mints must be resolved first"
    },
    {
      "code": 6016,
      "name": "invalidStatus",
      "msg": "Invalid status for operation"
    },
    {
      "code": 6017,
      "name": "timeoutNotReached",
      "msg": "Timeout not reached"
    },
    {
      "code": 6018,
      "name": "deadlineExpired",
      "msg": "Deadline expired"
    },
    {
      "code": 6019,
      "name": "deadlineNotExpired",
      "msg": "Deadline not yet expired"
    },
    {
      "code": 6020,
      "name": "vaultHealthy",
      "msg": "Vault is healthy, cannot liquidate"
    },
    {
      "code": 6021,
      "name": "insufficientDebt",
      "msg": "Insufficient debt"
    },
    {
      "code": 6022,
      "name": "unauthorized",
      "msg": "unauthorized"
    },
    {
      "code": 6023,
      "name": "invalidValue",
      "msg": "Invalid value"
    },
    {
      "code": 6024,
      "name": "kickActive",
      "msg": "A kick/auction is active on this vault"
    },
    {
      "code": 6025,
      "name": "noActiveKick",
      "msg": "No active kick on this vault"
    },
    {
      "code": 6026,
      "name": "vaultFrozen",
      "msg": "Vault is frozen after an inconclusive auction"
    },
    {
      "code": 6027,
      "name": "kickOnCooldown",
      "msg": "Vault is on kick cooldown"
    },
    {
      "code": 6028,
      "name": "bidNotOpen",
      "msg": "Auction is not open for bids"
    },
    {
      "code": 6029,
      "name": "auctionNotEnded",
      "msg": "Auction has not ended"
    },
    {
      "code": 6030,
      "name": "noReauctionAvailable",
      "msg": "Reauction already used for this vault"
    },
    {
      "code": 6031,
      "name": "belowMinThreshold",
      "msg": "Threshold below protocol minimum"
    },
    {
      "code": 6032,
      "name": "aboveMaxThreshold",
      "msg": "Threshold above protocol maximum"
    },
    {
      "code": 6033,
      "name": "insufficientDeposit",
      "msg": "Insufficient deposit"
    },
    {
      "code": 6034,
      "name": "mathOverflow",
      "msg": "Arithmetic overflow"
    },
    {
      "code": 6035,
      "name": "unresolvedBurns",
      "msg": "Active burns must be resolved before liquidation"
    },
    {
      "code": 6036,
      "name": "poolNotInitialized",
      "msg": "Pool not initialized"
    },
    {
      "code": 6037,
      "name": "belowMinimumBurn",
      "msg": "Below minimum burn amount"
    },
    {
      "code": 6038,
      "name": "maxBurnRequestsReached",
      "msg": "Maximum burn requests per vault reached"
    },
    {
      "code": 6039,
      "name": "onlyUserCanInitiate",
      "msg": "Only user can initiate this operation"
    },
    {
      "code": 6040,
      "name": "burnInvalidatedByLiquidation",
      "msg": "Burn invalidated by liquidation"
    },
    {
      "code": 6041,
      "name": "maxVaultsReached",
      "msg": "Maximum vault count reached"
    },
    {
      "code": 6042,
      "name": "invalidConfig",
      "msg": "Invalid configuration value"
    },
    {
      "code": 6043,
      "name": "routerAlreadySet",
      "msg": "Liquidity router already set"
    },
    {
      "code": 6044,
      "name": "onlyRouter",
      "msg": "Only liquidity router can call this"
    },
    {
      "code": 6045,
      "name": "onlyDeployer",
      "msg": "Only deployer can call this"
    },
    {
      "code": 6046,
      "name": "mintNonceMismatch",
      "msg": "Vault mint nonce mismatch"
    },
    {
      "code": 6047,
      "name": "xmrAmountTooSmall",
      "msg": "XMR amount too small (minimum 1e4 atomic units)"
    },
    {
      "code": 6048,
      "name": "invalidCollateralAccount",
      "msg": "Invalid collateral mint or token account"
    },
    {
      "code": 6049,
      "name": "invalidMarketPool",
      "msg": "Invalid market pool or pool token account"
    },
    {
      "code": 6050,
      "name": "marketNotInitialized",
      "msg": "Market pool is not initialized"
    },
    {
      "code": 6051,
      "name": "marketNotActive",
      "msg": "Market liquidity or depth below activation floor"
    },
    {
      "code": 6052,
      "name": "invalidCoLpRequest",
      "msg": "Co-LP request is invalid or expired"
    },
    {
      "code": 6053,
      "name": "coLpAmountMismatch",
      "msg": "Co-LP amount does not match the pool-proportional requirement"
    },
    {
      "code": 6054,
      "name": "coLpConcentrationCap",
      "msg": "Co-LP concentration cap exceeded"
    },
    {
      "code": 6055,
      "name": "insufficientLpBuffer",
      "msg": "Insufficient idle redemption buffer"
    },
    {
      "code": 6056,
      "name": "slippageExceeded",
      "msg": "Swap output below minimum"
    },
    {
      "code": 6057,
      "name": "vaultHealthyEndogenous",
      "msg": "Vault is healthy under the active endogenous liquidation threshold"
    },
    {
      "code": 6058,
      "name": "bootstrapDebtCapExceeded",
      "msg": "Bootstrap debt cap exceeded"
    },
    {
      "code": 6059,
      "name": "invalidWsxmrAccount",
      "msg": "Invalid wsXMR mint or token account"
    },
    {
      "code": 6060,
      "name": "vaultNotAllowlisted",
      "msg": "Vault creator is not allowlisted by protocol governance"
    },
    {
      "code": 6061,
      "name": "invalidAuthorityTransfer",
      "msg": "Invalid or incomplete authority transfer"
    },
    {
      "code": 6062,
      "name": "capIncreaseTimelocked",
      "msg": "Bootstrap debt-cap increase is still timelocked"
    },
    {
      "code": 6063,
      "name": "redemptionNotOpen",
      "msg": "Par redemption is not open until the auction has opened"
    },
    {
      "code": 6064,
      "name": "securityFlagTimelocked",
      "msg": "Security-flag change is still timelocked"
    }
  ],
  "types": [
    {
      "name": "auction",
      "docs": [
        "Bonded-kick Dutch haircut auction.",
        "",
        "Triggering `kick()` requires proven undercoverage against the endogenous",
        "market TWAP liquidation threshold (or the vault's declared par threshold",
        "when the endogenous market is inactive). Settlement pricing never consults",
        "an external oracle — the auction discovers the collateral fraction needed",
        "to clear the vault's wsXMR debt.",
        "",
        "Lifecycle (times are unix seconds):",
        "1. `kick()` posts a collateral bond into the vault's bond-escrow PDA → GRACE.",
        "The LP cancels by restoring effective coverage via `deposit_collateral`",
        "or `repay_debt` (bond → vault).",
        "2. After `KICK_GRACE_SECONDS`, keepers unwind co-LP positions and resolve",
        "in-flight burns, then `open_auction()` snapshots `offered_collateral`",
        "(free collateral; mint key bonds excluded) and bumps both nonces.",
        "3. During `AUCTION_OPEN_DELAY_SECONDS` bids still revert — the LP may",
        "repay debt in full to cancel outright (bond → vault).",
        "4. ACTIVE: `X(t)` ascends linearly from `HAIRCUT_FLOOR_BPS` (5%) to",
        "`HAIRCUT_START_BPS` (100%) over `AUCTION_DURATION_SECONDS`. First bid",
        "wins: bidder burns the vault's full actual debt in wsXMR and receives",
        "`X(t)%` of `offered_collateral`. Kicker receives `CHIP_BPS` of the",
        "surplus and their bond back: kicks are objectively coverage-gated, so",
        "a low clearing fraction is a consequence of beta's high par floor",
        "rather than evidence of a wrongful kick.",
        "5. ENDED with no bid → `resolve_kick()` freezes the vault and forfeits the",
        "bond to the vault. `reauction()` retries discovery once; `backstop_vault()`",
        "lets a healthy LP absorb a frozen vault's debt and free collateral."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "docs": [
              "Vault this auction belongs to (one auction per vault)"
            ],
            "type": "pubkey"
          },
          {
            "name": "kicker",
            "docs": [
              "Who posted the kick bond"
            ],
            "type": "pubkey"
          },
          {
            "name": "bond",
            "docs": [
              "Bond held in the bond-escrow PDA (collateral base units)"
            ],
            "type": "u64"
          },
          {
            "name": "kickTime",
            "docs": [
              "Kick timestamp"
            ],
            "type": "i64"
          },
          {
            "name": "auctionEnd",
            "docs": [
              "open_time + OPEN_DELAY + DURATION — no-bid resolution point. Zero until",
              "the auction is actually opened; the price clock must not consume auction",
              "time while keepers are still unwinding positions/resolving burns."
            ],
            "type": "i64"
          },
          {
            "name": "openTime",
            "docs": [
              "Timestamp when open_auction transitioned the kick. The Dutch price curve",
              "and open delay start here, not at the original kick timestamp."
            ],
            "type": "i64"
          },
          {
            "name": "offeredCollateral",
            "docs": [
              "Free collateral snapshotted at open_auction (collateral base units)"
            ],
            "type": "u64"
          },
          {
            "name": "auctionOpened",
            "docs": [
              "True once open_auction() ran the grace→auction transition"
            ],
            "type": "bool"
          },
          {
            "name": "active",
            "docs": [
              "True while the kick is unresolved"
            ],
            "type": "bool"
          },
          {
            "name": "isReauction",
            "docs": [
              "True when this kick was started via reauction"
            ],
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "burnLifecycleEvent",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "requestId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "user",
            "type": "pubkey"
          },
          {
            "name": "action",
            "type": "u8"
          },
          {
            "name": "xmrAmount",
            "type": "u64"
          },
          {
            "name": "wsxmrAmount",
            "type": "u64"
          },
          {
            "name": "deadline",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "burnRequest",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "requestId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "user",
            "type": "pubkey"
          },
          {
            "name": "lpVault",
            "type": "pubkey"
          },
          {
            "name": "wsxmrAmount",
            "docs": [
              "wsXMR burned (8 decimals)"
            ],
            "type": "u64"
          },
          {
            "name": "xmrAmount",
            "docs": [
              "Equivalent XMR atomic units (12 decimals)"
            ],
            "type": "u64"
          },
          {
            "name": "lockedCollateral",
            "docs": [
              "Base collateral locked for this burn"
            ],
            "type": "u64"
          },
          {
            "name": "rewardCollateral",
            "docs": [
              "Extra collateral locked as burn reward"
            ],
            "type": "u64"
          },
          {
            "name": "userClaimCommitment",
            "docs": [
              "User's Ed25519 commitment: keccak256(compress(secret · G))"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "userPublicKey",
            "docs": [
              "User's compressed Ed25519 public spend key (for Monero address derivation + slash verification)"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "userViewKey",
            "docs": [
              "User's Ed25519 public view key (x-coordinate)"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "thresholdAtRequest",
            "docs": [
              "Vault threshold snapshot at request time (par settlement rate for",
              "slashes, lamports per 1e8 wsXMR — EVM thresholdAtRequest parity)"
            ],
            "type": "u128"
          },
          {
            "name": "secretHash",
            "docs": [
              "Hash of LP's secret (set in propose_hash)"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "lpPublicSpendKey",
            "docs": [
              "LP's Ed25519 public spend key (x-coordinate) — set at propose_hash"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "reservedLpPublicViewKey",
            "docs": [
              "Reserved layout slot. Burn payout addresses use the user's view key;",
              "the legacy LP public-view-key argument was meaningless and is not stored."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "revealedSecret",
            "docs": [
              "LP's revealed Ed25519 secret (set by reveal_burn_secret / finalize_burn)"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "userSecret",
            "docs": [
              "User's revealed Ed25519 spend secret. This is distinct from the LP secret:",
              "slash/decline claims must persist it on-chain so the LP can sweep back XMR."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "auctionSlashClaim",
            "docs": [
              "Collateral claim deferred by auction-time resolution until the user reveals",
              "user_secret. Zero once claimed or when no auction claim exists."
            ],
            "type": "u64"
          },
          {
            "name": "deadline",
            "docs": [
              "Deadline unix timestamp"
            ],
            "type": "i64"
          },
          {
            "name": "vaultLiquidationNonce",
            "docs": [
              "Snapshot of vault liquidation nonce at creation"
            ],
            "type": "u64"
          },
          {
            "name": "normalizedDebtAmount",
            "docs": [
              "Normalized debt amount deducted at settlement (0 until then — debt is NOT",
              "reduced at request time, eliminating index-shift debt inflation bugs)"
            ],
            "type": "u64"
          },
          {
            "name": "abandoned",
            "docs": [
              "True when the LP abandoned a PROPOSED burn — the user's wsXMR remains",
              "claimable via resolve_declined_proposal (requires userSecret reveal)"
            ],
            "type": "bool"
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "burnStatus"
              }
            }
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "ammPriceAtRequest",
            "docs": [
              "AMM settlement price when the burn was requested; zero if the pool had no",
              "usable history. Appended last so existing field offsets do not move."
            ],
            "type": "u128"
          }
        ]
      }
    },
    {
      "name": "burnStatus",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "invalid"
          },
          {
            "name": "requested"
          },
          {
            "name": "proposed"
          },
          {
            "name": "committed"
          },
          {
            "name": "completed"
          },
          {
            "name": "slashed"
          },
          {
            "name": "cancelled"
          }
        ]
      }
    },
    {
      "name": "coLpPosition",
      "docs": [
        "A full-range co-market-making position in the protocol-owned wsXMR/collateral",
        "pool. The LP vault supplies the collateral leg and the user supplies the",
        "wsXMR leg at entry. Ownership is economic rather than asset-specific: at",
        "unwind the position value is split 50/50 at the short-window TWAP, with the",
        "vault share favoring collateral and the user share favoring wsXMR only as",
        "the residual balancing asset. Accrued input-token fees split 50/50 in kind."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "vault",
            "docs": [
              "LP vault that supplied the collateral leg"
            ],
            "type": "pubkey"
          },
          {
            "name": "user",
            "docs": [
              "User that supplied the wsXMR leg"
            ],
            "type": "pubkey"
          },
          {
            "name": "collateralOriginal",
            "docs": [
              "Collateral base units originally deployed from the vault"
            ],
            "type": "u64"
          },
          {
            "name": "wsxmrOriginal",
            "docs": [
              "wsXMR base units originally deployed by the user"
            ],
            "type": "u64"
          },
          {
            "name": "liquidity",
            "docs": [
              "Pool shares jointly owned by this position"
            ],
            "type": "u128"
          },
          {
            "name": "createdAt",
            "docs": [
              "Unix timestamp of position creation"
            ],
            "type": "i64"
          },
          {
            "name": "nonce",
            "docs": [
              "Nonce used in the PDA seed (global request nonce at creation)"
            ],
            "type": "u64"
          },
          {
            "name": "active",
            "docs": [
              "True while the position is open. The account is retained for indexing/audit."
            ],
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "oracleCredit",
            "docs": [
              "Risk-weighted external liquidity credit attributable to this position.",
              "Zero for LP self-opens; discounted for user-requested positions."
            ],
            "type": "u128"
          },
          {
            "name": "collateralFeeIndexCheckpoint",
            "docs": [
              "Market collateral fee index checkpoint at position open."
            ],
            "type": "u128"
          },
          {
            "name": "wsxmrFeeIndexCheckpoint",
            "docs": [
              "Market wsXMR fee index checkpoint at position open."
            ],
            "type": "u128"
          }
        ]
      }
    },
    {
      "name": "coLpRequest",
      "docs": [
        "On-chain co-LP open request. The user's wsXMR is escrowed when the request",
        "is created; the vault LP fulfills it by supplying the proportional collateral",
        "leg. No off-chain signature or trusted keeper authorization is involved."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "requestId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "user",
            "type": "pubkey"
          },
          {
            "name": "wsxmrAmount",
            "type": "u64"
          },
          {
            "name": "minCollateralAmount",
            "docs": [
              "Minimum collateral the user requires the LP to pair. Because fulfillment",
              "uses the pool-proportional exact collateral amount, this is a direct",
              "user-supplied anti-manipulation/fairness floor."
            ],
            "type": "u64"
          },
          {
            "name": "deadline",
            "type": "i64"
          },
          {
            "name": "positionNonce",
            "type": "u64"
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "coLpRequestStatus"
              }
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "coLpRequestStatus",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "invalid"
          },
          {
            "name": "requested"
          },
          {
            "name": "completed"
          },
          {
            "name": "cancelled"
          }
        ]
      }
    },
    {
      "name": "globalState",
      "serialization": "bytemuck",
      "repr": {
        "kind": "c"
      },
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "authority",
            "docs": [
              "Deployer/admin pubkey. Mutated only through the two-step",
              "transfer_authority/accept_authority handshake."
            ],
            "type": "pubkey"
          },
          {
            "name": "wsxmrMint",
            "docs": [
              "wsXMR SPL Token 2022 mint address"
            ],
            "type": "pubkey"
          },
          {
            "name": "collateralMint",
            "docs": [
              "Collateral SPL token mint (Wrapped SOL / NATIVE_MINT; 9 decimals)"
            ],
            "type": "pubkey"
          },
          {
            "name": "pendingAuthority",
            "docs": [
              "Pending authority in the two-step transfer handshake. Zero when no",
              "transfer is in progress. This slot replaced the removed liquidity-router",
              "trusted hot path; there is intentionally no router exemption anywhere."
            ],
            "type": "pubkey"
          },
          {
            "name": "marketPool",
            "docs": [
              "Program-owned endogenous wsXMR/collateral market pool PDA"
            ],
            "type": "pubkey"
          },
          {
            "name": "globalTotalDebt",
            "docs": [
              "Total wsXMR debt across all vaults (8 decimals)"
            ],
            "type": "u64"
          },
          {
            "name": "globalDebtIndex",
            "docs": [
              "Debt multiplier for O(1) proportional forgiveness (scaled 1e18, stored as u64).",
              "Fixed at INITIAL_DEBT_INDEX — no buy-and-burn modifies it, but the",
              "normalized-debt machinery is retained for EVM accounting parity."
            ],
            "type": "u64"
          },
          {
            "name": "globalPendingCollateral",
            "docs": [
              "Pending collateral withdrawals queued in PendingReturns accounts.",
              "Backed by the program_collateral_ata pool."
            ],
            "type": "u64"
          },
          {
            "name": "globalPendingSol",
            "docs": [
              "Pending SOL/lamport withdrawals queued in PendingReturns accounts (griefing deposits only)"
            ],
            "type": "u64"
          },
          {
            "name": "globalBadDebt",
            "docs": [
              "Unbacked wsXMR from liquidation shortfalls"
            ],
            "type": "u64"
          },
          {
            "name": "globalPendingBurnDebt",
            "docs": [
              "wsXMR debt currently locked in pending burn requests"
            ],
            "type": "u64"
          },
          {
            "name": "requestNonce",
            "docs": [
              "Deprecated shared request nonce, retained only as reserved layout space.",
              "Request IDs are client-chosen and PDA uniqueness is enforced by init."
            ],
            "type": "u64"
          },
          {
            "name": "vaultCount",
            "docs": [
              "Number of vault PDAs ever created. Debt reconciliation must include all",
              "of them; otherwise a partial vault subset could artificially lower the cap."
            ],
            "type": "u64"
          },
          {
            "name": "allowlistDisableAfter",
            "docs": [
              "Timelocked allowlist-disable proposal. Zero means no proposal pending;",
              "the first set_vault_allowlist_enabled(false) call schedules the change",
              "and a matching call at or after this time applies it. Enabling the",
              "allowlist is always immediate (protective direction)."
            ],
            "type": "i64"
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "vaultAllowlistEnabled",
            "docs": [
              "Non-zero requires every new vault LP to have a governance-created",
              "VaultAllowlistEntry. Enabled by default for capped-beta operation."
            ],
            "type": "u8"
          },
          {
            "name": "reserved",
            "docs": [
              "Explicit padding so the struct is Pod-compatible (no implicit alignment padding)"
            ],
            "type": {
              "array": [
                "u8",
                6
              ]
            }
          }
        ]
      }
    },
    {
      "name": "marketPool",
      "docs": [
        "Program-owned constant-product wsXMR/collateral market and its endogenous",
        "risk oracle. This is deliberately not an Orca/Uniswap clone: the deciding",
        "requirement is exact internal transition semantics, not a blanket inability",
        "to observe external AMMs (Raydium CPMM/CLMM and Meteora DLMM keep on-chain",
        "observation buffers). Every swap/liquidity transition accrues the",
        "pre-transition state before mutating reserves; multi-window confidence and",
        "the harmonic-liquidity gate are the safety rationale."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "collateralMint",
            "type": "pubkey"
          },
          {
            "name": "wsxmrMint",
            "type": "pubkey"
          },
          {
            "name": "collateralVault",
            "docs": [
              "SPL token account holding the pool collateral leg; authority = this PDA."
            ],
            "type": "pubkey"
          },
          {
            "name": "wsxmrVault",
            "docs": [
              "Token-2022 account holding the pool wsXMR leg; authority = this PDA."
            ],
            "type": "pubkey"
          },
          {
            "name": "colpRequestEscrow",
            "docs": [
              "Collateral token account holding wsXMR escrowed in unfulfilled co-LP",
              "requests (despite the legacy field name, this is a wsXMR account)."
            ],
            "type": "pubkey"
          },
          {
            "name": "collateralReserve",
            "type": "u64"
          },
          {
            "name": "wsxmrReserve",
            "type": "u64"
          },
          {
            "name": "totalShares",
            "type": "u128"
          },
          {
            "name": "protocolColpShares",
            "docs": [
              "Current open co-LP shares. Included in total_shares; tracked separately",
              "for transparency/concentration checks. Despite the legacy name this is",
              "all position shares, including user-requested positions."
            ],
            "type": "u128"
          },
          {
            "name": "createdAt",
            "docs": [
              "Pool creation timestamp; risk windows are unavailable before they have fully elapsed."
            ],
            "type": "i64"
          },
          {
            "name": "lastUpdate",
            "docs": [
              "Last timestamp through which risk buckets have been accrued."
            ],
            "type": "i64"
          },
          {
            "name": "bucketWidth",
            "docs": [
              "Width of one risk bucket in seconds. Chosen at initialization as",
              "ceil(long_window/32), so the ring covers the long window plus boundary slack while staying inside Solana BPF stack/account limits."
            ],
            "type": "i64"
          },
          {
            "name": "twapWindows",
            "docs": [
              "TWAP/risk windows in seconds: short, medium, long."
            ],
            "type": {
              "array": [
                "u32",
                3
              ]
            }
          },
          {
            "name": "minLiquidity",
            "docs": [
              "Minimum harmonic share liquidity required in every window (and currently)."
            ],
            "type": "u128"
          },
          {
            "name": "minDepthValue",
            "docs": [
              "Minimum current balanced pool depth, denominated in collateral base units,",
              "valuing wsXMR conservatively at the weakest window price."
            ],
            "type": "u64"
          },
          {
            "name": "buckets",
            "docs": [
              "Ring of fixed-width buckets. `bucket_width` is selected so this covers",
              "at least the long window plus boundary slack."
            ],
            "type": {
              "array": [
                {
                  "defined": {
                    "name": "riskBucket"
                  }
                },
                32
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          },
          {
            "name": "externalColpCredit",
            "docs": [
              "Risk-weighted external liquidity credit. Direct LP self-opens contribute",
              "zero; user-requested positions contribute only a discount of their shares",
              "because the vault still supplies the collateral leg."
            ],
            "type": "u128"
          },
          {
            "name": "bootstrapDebtCap",
            "docs": [
              "Deployment-governed hard cap on total wsXMR debt while the endogenous",
              "oracle is inactive. Zero means static-fallback minting is disabled."
            ],
            "type": "u64"
          },
          {
            "name": "bootstrapVaultDebtCap",
            "docs": [
              "Per-vault wsXMR debt cap while the endogenous oracle is inactive."
            ],
            "type": "u64"
          },
          {
            "name": "pendingMintDebt",
            "docs": [
              "Global wsXMR-denominated mint exposure reserved by unresolved requests.",
              "This prevents parallel pending mints from racing around the bootstrap cap."
            ],
            "type": "u64"
          },
          {
            "name": "collateralFeeIndex",
            "docs": [
              "Cumulative collateral-input trading fees per pool share, scaled by",
              "FEE_INDEX_PRECISION. Positions checkpoint this index at open so fees",
              "can be split 50/50 independently of the value-split principal legs."
            ],
            "type": "u128"
          },
          {
            "name": "wsxmrFeeIndex",
            "docs": [
              "Cumulative wsXMR-input trading fees per pool share, scaled by",
              "FEE_INDEX_PRECISION."
            ],
            "type": "u128"
          },
          {
            "name": "collateralFeesUnclaimed",
            "docs": [
              "Exact collateral-input fees not yet removed by a co-LP unwind. This is a",
              "deliberately conservative backing ledger: index/rounding dust can leave",
              "it slightly high, but it must never overstate principal backing."
            ],
            "type": "u64"
          },
          {
            "name": "wsxmrFeesUnclaimed",
            "docs": [
              "Exact wsXMR-input fees not yet removed by a co-LP unwind."
            ],
            "type": "u64"
          },
          {
            "name": "lastSwapSlot",
            "docs": [
              "Last slot containing a swap. Unwinds use TWAP/entry-price value splitting;",
              "this slot is retained as defense-in-depth evidence for keepers and future guards."
            ],
            "type": "u64"
          },
          {
            "name": "oracleEnabled",
            "docs": [
              "Authority-controlled oracle gate. Zero means the endogenous risk engine",
              "always fails closed to static terms even if every market floor is met."
            ],
            "type": "u8"
          },
          {
            "name": "bootstrapCapsConfigured",
            "docs": [
              "Set permanently after the first nonzero cap configuration. The initial",
              "zero-debt deployment configuration may apply immediately exactly once;",
              "later zero-cap/zero-debt cycles do not re-enable instant cap raises."
            ],
            "type": "u8"
          },
          {
            "name": "pendingBootstrapDebtCap",
            "docs": [
              "Timelocked bootstrap-cap proposal. Values become active only through a",
              "matching set_bootstrap_debt_caps call after bootstrap_cap_update_after."
            ],
            "type": "u64"
          },
          {
            "name": "pendingBootstrapVaultDebtCap",
            "type": "u64"
          },
          {
            "name": "bootstrapCapUpdateAfter",
            "type": "i64"
          },
          {
            "name": "oracleEnableAfter",
            "docs": [
              "Timelocked oracle-enable proposal. Zero means no proposal pending; the",
              "first set_oracle_enabled(true) call schedules activation at this time",
              "and a second call at or after it flips the flag."
            ],
            "type": "i64"
          },
          {
            "name": "oraclePriceReference",
            "docs": [
              "Rate-limited reference price used as the input to risk-bucket accrual.",
              "This is not itself the TWAP; it is the anti-spike oracle input state."
            ],
            "type": "u128"
          }
        ]
      }
    },
    {
      "name": "mintLifecycleEvent",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "requestId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "vault",
            "type": "pubkey"
          },
          {
            "name": "initiator",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "action",
            "type": "u8"
          },
          {
            "name": "xmrAmount",
            "type": "u64"
          },
          {
            "name": "wsxmrAmount",
            "type": "u64"
          },
          {
            "name": "timeout",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "mintRequest",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "requestId",
            "docs": [
              "Unique request identifier (hash of initiator+lp+xmr_amount+commitment+nonce)"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "initiator",
            "docs": [
              "Who paid the griefing deposit"
            ],
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "docs": [
              "Destination for minted wsXMR"
            ],
            "type": "pubkey"
          },
          {
            "name": "lpVault",
            "docs": [
              "LP vault pubkey"
            ],
            "type": "pubkey"
          },
          {
            "name": "xmrAmount",
            "docs": [
              "XMR atomic units (12 decimals)"
            ],
            "type": "u64"
          },
          {
            "name": "wsxmrAmount",
            "docs": [
              "wsXMR amount (8 decimals)"
            ],
            "type": "u64"
          },
          {
            "name": "feeAmount",
            "docs": [
              "Portion of wsxmr_amount going to LP as fee"
            ],
            "type": "u64"
          },
          {
            "name": "claimCommitment",
            "docs": [
              "Ed25519 commitment: keccak256(compress(secret · G)) binding the user's secret"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "userPublicKey",
            "docs": [
              "User's compressed Ed25519 public spend key (for Monero address derivation)"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "lpPublicSpendKey",
            "docs": [
              "LP's Ed25519 public spend key (x-coordinate) — set at provide_lp_key"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "lpPublicViewKey",
            "docs": [
              "LP's Ed25519 public view key (x-coordinate) — set at provide_lp_key"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "lpCommitment",
            "docs": [
              "LP's Ed25519 commitment: keccak256(compress(lp_secret · G))"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "timeout",
            "docs": [
              "Expiry unix timestamp (also reused as the LP claim-window deadline for",
              "KeyCancelled / ExpiredReady states)"
            ],
            "type": "i64"
          },
          {
            "name": "griefingDeposit",
            "docs": [
              "SOL lamports deposited as anti-spam"
            ],
            "type": "u64"
          },
          {
            "name": "lockedCollateral",
            "docs": [
              "Collateral shares locked as the key bond (provide_lp_key) / par lock (set_mint_ready)"
            ],
            "type": "u64"
          },
          {
            "name": "thresholdAtReady",
            "docs": [
              "Vault threshold snapshot at set_mint_ready (par settlement rate,",
              "lamports per 1e8 wsXMR — EVM thresholdAtReady parity)"
            ],
            "type": "u128"
          },
          {
            "name": "normalizedDebtAmount",
            "docs": [
              "Normalized debt amount stored for consistent accounting"
            ],
            "type": "u64"
          },
          {
            "name": "vaultMintNonce",
            "docs": [
              "Snapshot of vault's mint_nonce at creation (for liquidation invalidation)"
            ],
            "type": "u64"
          },
          {
            "name": "revealedSecret",
            "docs": [
              "User's revealed Ed25519 secret (set by reveal_secret, read by finalize_mint)"
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "status",
            "type": {
              "defined": {
                "name": "mintStatus"
              }
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "mintStatus",
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "invalid"
          },
          {
            "name": "pending"
          },
          {
            "name": "keyProvided"
          },
          {
            "name": "ready"
          },
          {
            "name": "secretRevealed"
          },
          {
            "name": "completed"
          },
          {
            "name": "cancelled"
          },
          {
            "name": "keyCancelled"
          },
          {
            "name": "expiredReady"
          }
        ]
      }
    },
    {
      "name": "pendingReturns",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "owner",
            "type": "pubkey"
          },
          {
            "name": "collateralAmount",
            "docs": [
              "Pending collateral token withdrawals"
            ],
            "type": "u64"
          },
          {
            "name": "solAmount",
            "docs": [
              "Pending SOL (lamport) withdrawals"
            ],
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "riskBucket",
      "docs": [
        "Fixed-width accumulator bucket used by the endogenous market-risk oracle.",
        "",
        "The program accrues the exact pre-state price/liquidity integral into these",
        "buckets before every state transition. Because all swaps and liquidity moves",
        "are protocol instructions (rather than external unobservable AMM CPIs), the",
        "time integral is exact up to the small boundary proration in `sample_window`."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "index",
            "docs": [
              "Bucket index: floor(unix_timestamp / bucket_width). Zero/negative means empty."
            ],
            "type": "i64"
          },
          {
            "name": "priceIntegral",
            "docs": [
              "Σ spot_price(collateral per 1e8 wsXMR) × elapsed_seconds inside this bucket."
            ],
            "type": "u128"
          },
          {
            "name": "inverseLiquidityIntegralQ64",
            "docs": [
              "Σ elapsed_seconds×2^64 / total_shares inside this bucket. Saturated when empty."
            ],
            "type": "u128"
          },
          {
            "name": "filledSeconds",
            "docs": [
              "Seconds actually accrued into this bucket. The live bucket is usually",
              "partial; scaling by the full width would bias every TWAP low."
            ],
            "type": "u32"
          }
        ]
      }
    },
    {
      "name": "vault",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "lpAddress",
            "docs": [
              "LP owner of this vault"
            ],
            "type": "pubkey"
          },
          {
            "name": "collateralAmount",
            "docs": [
              "Idle collateral base units held by the vault escrow — includes locked_collateral.",
              "Deployed co-LP collateral is tracked separately in deployed_collateral."
            ],
            "type": "u64"
          },
          {
            "name": "lockedCollateral",
            "docs": [
              "Collateral reserved for pending burns/mints (still inside collateral_amount)"
            ],
            "type": "u64"
          },
          {
            "name": "burnLockedCollateral",
            "docs": [
              "Portion of locked_collateral reserved specifically for in-flight burn",
              "requests. Kick/cure accounting counts this reserve as backing because the",
              "corresponding debt remains in obligations until the burn resolves."
            ],
            "type": "u64"
          },
          {
            "name": "normalizedDebt",
            "docs": [
              "Normalized debt: actual_debt = normalized_debt * global_debt_index / 1e18"
            ],
            "type": "u64"
          },
          {
            "name": "pendingDebt",
            "docs": [
              "Reserved capacity for pending mints (not liquidatable)"
            ],
            "type": "u64"
          },
          {
            "name": "pendingBurnDebt",
            "docs": [
              "wsXMR debt reserved by non-terminal burn requests. Debt is reduced only",
              "at settlement, so this separate cumulative reservation prevents parallel",
              "burns from exceeding the vault's actual debt."
            ],
            "type": "u64"
          },
          {
            "name": "abandonedBurnDebt",
            "docs": [
              "wsXMR debt reserved by abandoned proposed burns awaiting late user claim",
              "or 30-day permissionless expiry. Excluded from circulating auction/repay/",
              "redeem debt so single-LP auctions cannot deadlock and abandoned liability",
              "remains backed until claimed or expired."
            ],
            "type": "u64"
          },
          {
            "name": "thresholdLamportsPerWsxmr",
            "docs": [
              "LP-declared par rate: lamports of collateral per 1e8 wsXMR. Defines mint",
              "capacity, coverage, and par settlement — the oracle-free replacement for",
              "price-derived collateral ratios (EVM thresholdSharesPerWsxmr parity)."
            ],
            "type": "u128"
          },
          {
            "name": "maxMintWsxmr",
            "docs": [
              "LP-configured absolute max single mint size in wsXMR (0 = no limit)",
              "(EVM maxMintWsxmr parity — replaces the price-relative max_mint_bps)"
            ],
            "type": "u64"
          },
          {
            "name": "mintGriefingDeposit",
            "docs": [
              "SOL lamports required per mint request (anti-spam griefing deposit)"
            ],
            "type": "u64"
          },
          {
            "name": "mintFeeBps",
            "docs": [
              "Fee LP charges for minting (basis points, max 1000)"
            ],
            "type": "u16"
          },
          {
            "name": "burnRewardBps",
            "docs": [
              "Reward LP pays to incentivize burning (basis points, max 1000)"
            ],
            "type": "u16"
          },
          {
            "name": "liquidationNonce",
            "docs": [
              "Incremented on auction open to invalidate all pending burns"
            ],
            "type": "u64"
          },
          {
            "name": "mintNonce",
            "docs": [
              "Incremented on auction open to invalidate all pending mints"
            ],
            "type": "u64"
          },
          {
            "name": "minBurnAmount",
            "docs": [
              "LP-configurable minimum burn amount (0 = use global default)"
            ],
            "type": "u64"
          },
          {
            "name": "activeBurnCount",
            "docs": [
              "Number of currently active (non-terminal) burn requests"
            ],
            "type": "u32"
          },
          {
            "name": "pendingMintCount",
            "docs": [
              "Number of mints in READY state — blocks state-changing vault ops until resolved"
            ],
            "type": "u32"
          },
          {
            "name": "mintTimeoutSeconds",
            "docs": [
              "LP-configured mint request timeout in seconds (EVM mintTimeoutBlocks parity)"
            ],
            "type": "i64"
          },
          {
            "name": "burnTimeoutSeconds",
            "docs": [
              "LP-configured burn request timeout in seconds (EVM burnTimeoutBlocks parity)"
            ],
            "type": "i64"
          },
          {
            "name": "whitelistedMinters",
            "docs": [
              "Whitelisted minters that bypass the griefing deposit (EVM whitelistedMinters parity)"
            ],
            "type": {
              "array": [
                "pubkey",
                32
              ]
            }
          },
          {
            "name": "whitelistedMinterCount",
            "docs": [
              "Number of entries in whitelisted_minters"
            ],
            "type": "u32"
          },
          {
            "name": "deployedCollateral",
            "docs": [
              "Collateral base units currently deployed in co-LP positions. In the",
              "deployed-vs-idle model this is NOT included in collateral_amount."
            ],
            "type": "u64"
          },
          {
            "name": "deployedWsxmr",
            "docs": [
              "wsXMR leg currently deployed in co-LP positions (owned by position users,",
              "tracked for transparency; never netted against debt before unwind)."
            ],
            "type": "u64"
          },
          {
            "name": "coLpShares",
            "docs": [
              "Aggregate pool shares attributable to this vault's co-LP positions."
            ],
            "type": "u128"
          },
          {
            "name": "maxCoLpRangeBps",
            "docs": [
              "LP's preferred max co-LP range width in basis points (EVM maxCoLPRangeBps parity)"
            ],
            "type": "u16"
          },
          {
            "name": "kickActive",
            "docs": [
              "A kick/auction is live on this vault — new mints/burns/withdrawals revert"
            ],
            "type": "bool"
          },
          {
            "name": "frozen",
            "docs": [
              "Vault froze after an inconclusive auction — only repay_debt,",
              "deposit_collateral, reauction and backstop_vault remain"
            ],
            "type": "bool"
          },
          {
            "name": "reauctionUsed",
            "docs": [
              "One-shot retry flag: true once a frozen vault has been reauctioned"
            ],
            "type": "bool"
          },
          {
            "name": "lastKickResolved",
            "docs": [
              "Timestamp of the last kick resolution — enforces KICK_COOLDOWN_SECONDS"
            ],
            "type": "i64"
          },
          {
            "name": "lastForcedExitAt",
            "docs": [
              "Timestamp of the latest holder force-settle/slash. While recent and the",
              "idle redemption buffer is below floor, anyone may recall this vault's",
              "co-LP collateral back to idle escrow (H1 holder-exit forcing function)."
            ],
            "type": "i64"
          },
          {
            "name": "active",
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "vaultAllowlistEntry",
      "docs": [
        "Governance-controlled permission to create one LP vault during capped beta.",
        "The account is keyed by LP so vault creation does not consume a scarce global",
        "slot and entries can be revoked independently."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "lp",
            "type": "pubkey"
          },
          {
            "name": "allowed",
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    }
  ]
};
