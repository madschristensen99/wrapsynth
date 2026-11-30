/** Phantom Agent — Seed-Based Wallet for WrapSynth
 * Manages the user's Ed25519 key pair for Monero atomic swaps. Generates a BIP-39 seed,
 * derives spend/view keys, and computes the commitment (keccak256 of the public key point)
 * that is submitted to the smart contract at mint/burn initiation.
 * 
 * The seed is stored in encrypted browser storage (IndexedDB, two-layer encryption)
 * for crash recovery. The agent is a singleton — reset between swaps to prevent state pollution.
 * 
 * Key concepts:
 * - secret: Ed25519 scalar (private spend key), revealed at mint finalization
 * - commitment: keccak256(scalarMultBase(secret)) — binds the user on-chain without revealing the secret
 * - Shared Monero address: derived via Ed25519 point addition of user + LP public keys
 * 
 * EIP-7702 safe: seed phrases are true user-controlled secrets, not signatures.
 */

import { toHex } from 'https://esm.sh/viem@2.7.0';
import { getUserAddress } from './viemClient.js?v=3.66';
import { createKeySet } from './seedManager.js?v=3.66';
import { storeSeed, loadSeed, hasStoredSeed } from './seedStorage.js?v=3.66';
import { showSeedGenerationModal } from './seedUI.js?v=3.66';
import { computeDepositAddress } from './moneroCrypto.js?v=3.66';

/** Phantom Agent State */
class PhantomAgent {
    constructor() {
        this.seed = null;            // BIP-39 seed phrase
        this.keySet = null;          // Derived keys (spend, view, message)
        this.secret = null;          // Private spend key (for contract)
        this.commitment = null;      // Ed25519 public key commitment
        this.moneroWallet = null;    // Monero wallet instance
        this.isInitialized = false;
        this.userWalletConnected = false;
    }

    /** Initialize the Phantom Agent with seed phrase
     * @param {string} action - 'MINT' or 'BURN'
     * @param {string} amount - Amount in human-readable format
     * @param {string} destination - Optional destination address for burns
     * @param {string} existingSeed - Optional existing seed phrase
     * @param {boolean} autoGenerate - If true, auto-generate wallet without UI (default: true)
     */
    async initialize(action, amount, destination = null, existingSeed = null, autoGenerate = true) {
        const address = getUserAddress();
        if (!address) {
            throw new Error('Wallet not connected');
        }

        console.log('Initializing Phantom Agent for', action);

        let seedData;
        
        if (existingSeed) {
            // Use provided seed
            console.log('Using provided seed phrase');
            this.seed = existingSeed;
            this.keySet = createKeySet(existingSeed);
            seedData = { seed: existingSeed, keySet: this.keySet };
        } else if (autoGenerate) {
            // Try to reuse existing stored seed first
            const { hasStoredSeed, loadSeed } = await import('./seedStorage.js?v=3.66');
            const userAddress = getUserAddress();
            const lookupKey = userAddress ? '0x' + userAddress.slice(2) : 'phantom-agent';
            if (lookupKey && hasStoredSeed(lookupKey)) {
                console.log('Reusing stored seed phrase');
                this.seed = await loadSeed(lookupKey);
                this.keySet = createKeySet(this.seed);
            } else {
                // Auto-generate wallet silently (MoneroSwap style)
                console.log('Auto-generating wallet...');
                const { generateSeedPhrase } = await import('./seedManager.js?v=3.66');
                this.seed = generateSeedPhrase(12);
                this.keySet = createKeySet(this.seed);
                seedData = { seed: this.seed, keySet: this.keySet };
                console.log('✅ Wallet auto-generated');

                // Show lightweight seed backup caution (no words on screen, just copy button)
                this._showSeedBackupCaution();

                // Store the new seed in browser storage for crash recovery
                const publicSpendKeyHex = toHex(this.keySet.publicSpendKey);
                try {
                    await storeSeed(this.seed, publicSpendKeyHex);
                    console.log('Seed stored for resume');
                } catch (e) {
                    console.warn('Could not store seed:', e.message);
                }
            }
        } else {
            // Show UI for manual seed management (optional)
            console.log('Showing seed generation UI...');
            seedData = await showSeedGenerationModal();
            this.seed = seedData.seed;
            this.keySet = seedData.keySet;
        }

        // Extract secret and commitment from keySet
        this.secret = this.keySet.secret;
        this.commitment = this.keySet.commitment;
        
        console.log('Commitment generated:', this.commitment);
        console.log('Public spend key:', toHex(this.keySet.publicSpendKey));

        // Initialize Monero wallet interface
        await this.initializeMoneroWallet();

        this.isInitialized = true;

        return {
            secret: this.secret,
            commitment: this.commitment,
            moneroAddress: this.getMoneroAddress(),
            publicSpendKey: this.keySet.publicSpendKey,
            publicViewKey: this.keySet.publicViewKey
        };
    }

    /** Show a lightweight, non-blocking caution toast after auto-generation.
     * Tells user the seed was auto-saved in browser and offers a copy button.
     * Does NOT display seed words on screen — only copy to clipboard.
     */
    _showSeedBackupCaution() {
        if (!this.seed) return;

        // Avoid duplicate toasts
        const existing = document.getElementById('seed-caution-toast');
        if (existing) existing.remove();

        const toast = document.createElement('div');
        toast.id = 'seed-caution-toast';
        toast.style.cssText = `
            position: fixed; bottom: 20px; right: 20px; z-index: 10000;
            max-width: 380px; padding: 16px 20px;
            background: var(--panel-2, #1a1a2e); border: 1px solid var(--line-2, #2a2a4a);
            border-radius: 12px; box-shadow: 0 8px 32px rgba(0,0,0,.4);
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            font-size: 13px; color: var(--text-2, #b0b0c0);
            display: flex; flex-direction: column; gap: 10px;
            animation: slideUp .3s ease;
        `;

        toast.innerHTML = `
            <div style="display: flex; align-items: flex-start; gap: 10px;">
                <span style="flex-shrink: 0; display: inline-flex; align-items: center; color: var(--text-2, #b0b0c0);"><svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg></span>
                <div>
                    <strong style="color: var(--fg, #e0e0f0); display: block; margin-bottom: 4px;">Wallet seed auto-saved</strong>
                    <span>A recovery seed was generated and saved in your browser. Back it up for safety — you'll need it to recover funds if your browser data is cleared.</span>
                </div>
            </div>
            <div style="display: flex; gap: 8px; align-self: flex-end;">
                <button id="seed-caution-copy" style="
                    padding: 6px 14px; font-size: 12px; cursor: pointer;
                    background: var(--panel-3, #2a2a4a); color: var(--fg, #e0e0f0);
                    border: 1px solid var(--line-2, #3a3a5a); border-radius: 6px;
                ">Copy seed</button>
                <button id="seed-caution-dismiss" style="
                    padding: 6px 14px; font-size: 12px; cursor: pointer;
                    background: transparent; color: var(--muted, #888);
                    border: none; border-radius: 6px;">Dismiss</button>
            </div>
        `;

        // Add slide-up animation
        const style = document.createElement('style');
        style.textContent = `@keyframes slideUp{from{opacity:0;transform:translateY(20px)}to{opacity:1;transform:none}}`;
        if (!document.getElementById('seed-caution-anim')) {
            style.id = 'seed-caution-anim';
            document.head.appendChild(style);
        }

        document.body.appendChild(toast);

        const copyBtn = document.getElementById('seed-caution-copy');
        const dismissBtn = document.getElementById('seed-caution-dismiss');

        copyBtn.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(this.seed);
                copyBtn.textContent = 'Copied!';
                copyBtn.style.color = '#3efce0';
                setTimeout(() => {
                    copyBtn.textContent = 'Copy seed';
                    copyBtn.style.color = '';
                }, 2000);
            } catch (e) {
                copyBtn.textContent = 'Copy failed';
            }
        });

        dismissBtn.addEventListener('click', () => toast.remove());

        // Auto-dismiss after 30 seconds
        setTimeout(() => { if (toast.parentNode) toast.remove(); }, 30000);
    }

    /** Load existing seed from encrypted storage.
     * Returns false if not found — caller must handle recovery.
     * @param {string} publicSpendKey - Hex public key to identify stored seed
     * @returns {Promise<boolean>} true if restored, false if not found
     */
    async loadExistingSeed(publicSpendKey = null) {
        console.log('Attempting to load existing seed...');

        if (!publicSpendKey) {
            console.warn('No publicSpendKey provided, cannot restore seed');
            return false;
        }

        const lookupKey = publicSpendKey.startsWith('0x')
            ? publicSpendKey
            : '0x' + publicSpendKey;

        if (hasStoredSeed(lookupKey)) {
            console.log('Found stored seed, requesting decryption...');
            const seed = await loadSeed(lookupKey);
            if (seed) {
                this.seed = seed;
                this.keySet = createKeySet(seed);
                this.secret = this.keySet.secret;
                this.commitment = this.keySet.commitment;
                this.isInitialized = true;
                console.log('Seed restored successfully');
                return true;
            }
            console.warn('Stored seed found but decryption failed');
        } else {
            console.warn('No stored seed found for publicSpendKey:', lookupKey.slice(0, 20) + '...');
        }

        return false;
    }

    /** Initialize Monero wallet interface (browser-compatible)
     * Note: Actual Monero operations are handled by the LP server
     * The browser only needs to display info and track state
     */
    async initializeMoneroWallet() {
        console.log('Initializing Monero wallet interface...');
        
        // For browser-based minting, we don't need full Monero wallet
        // The LP server will provide the actual deposit address
        // We just need to track the commitment and provide a placeholder
        
        // Generate a deterministic placeholder address from the secret
        // In production, the LP server provides the real address
        const primaryAddress = this.generatePlaceholderAddress();
        console.log('Placeholder Monero address:', primaryAddress);
        console.log('Note: LP server will provide actual deposit address');
        
        // Import Monero RPC client for read-only operations
        const { getMoneroRpc } = await import('./moneroRpc.js?v=3.66');
        const rpc = getMoneroRpc();
        
        // Store wallet instance with helper methods
        this.moneroWallet = {
            primaryAddress: primaryAddress,
            rpc: rpc,
            
            async getBalance() {
                console.warn('Balance checking handled by LP server');
                return 0n;
            },
            
            async sendTransaction(destination, amount) {
                throw new Error('Sending Monero transactions must be done through LP server or external wallet');
            },
            
            async scanForDeposit(expectedAmount, startHeight) {
                console.log('Deposit scanning handled by LP server');
                return null;
            },
            
            async scanForPTLC(secretHash, startHeight) {
                console.log('PTLC scanning handled by LP server');
                return null;
            },
            
            async claimPTLC(commitment, revealedSecret, destinationAddress) {
                throw new Error('PTLC claiming must be done through LP server or external wallet');
            },
            
            async getHeight() {
                return await rpc.getHeight();
            }
        };
    }

    /** Generate Monero address from keys
     * Note: This is a simplified placeholder
     * In production, use proper Monero address encoding
     */
    generatePlaceholderAddress() {
        if (this.keySet) {
            return this.keySet.moneroAddress;
        }
        return 'LP_WILL_PROVIDE_ADDRESS';
    }

    /** Get the seed phrase (for backup/export)
     * WARNING: Only expose this when user explicitly requests it
     */
    getSeedPhrase() {
        if (!this.seed) {
            throw new Error('Agent not initialized');
        }
        return this.seed;
    }

    /** Derive shared Monero address from LP's public keys
     * Uses Ed25519 point addition to combine keys and derives a real Monero address
     * @param {string} lpPublicSpendKeyHex - LP's Ed25519 public spend key (0x-prefixed hex)
     * @param {string} lpPublicViewKeyHex - LP's Ed25519 public view key (0x-prefixed hex)
     * @returns {Promise<string>} Shared Monero address
     */
    async deriveSharedMoneroAddress(lpPublicSpendKeyHex, lpPublicViewKeyHex) {
        if (!this.keySet) {
            throw new Error('Agent not initialized');
        }

        const userPublicKeyHex = toHex(this.keySet.publicSpendKey);

        console.log('Deriving shared Monero address:');
        console.log('  LP Public Spend Key:', lpPublicSpendKeyHex.slice(0, 10) + '...' + lpPublicSpendKeyHex.slice(-8));
        console.log('  LP Public View Key:', lpPublicViewKeyHex.slice(0, 10) + '...' + lpPublicViewKeyHex.slice(-8));
        console.log('  User Public Key:', userPublicKeyHex.slice(0, 10) + '...' + userPublicKeyHex.slice(-8));

        const address = await computeDepositAddress(userPublicKeyHex, lpPublicSpendKeyHex, lpPublicViewKeyHex);
        console.log('  Derived deposit address:', address);
        return address;
    }

    /** Show seed phrase backup UI for auto-generated wallets
     * Allows users to backup their seed after auto-generation
     */
    async showSeedBackup() {
        if (!this.seed) {
            throw new Error('Agent not initialized');
        }
        
        const words = this.seed.split(' ');
        const modal = document.createElement('div');
        modal.className = 'modal-overlay';
        modal.innerHTML = `
            <div class="modal-content seed-modal">
                <div class="modal-header">
                    <h2>🔐 Backup Your Wallet</h2>
                    <button class="btn-close" onclick="this.closest('.modal-overlay')remove()">×</button>
                </div>
                <div class="modal-body">
                    <div class="warning-box">
                        <strong>⚠️ Important:</strong>
                        <p>Save these 12 words to recover your Monero funds if needed.</p>
                    </div>
                    <div class="seed-words-grid">
                        ${words.map((word, i) => `
                            <div class="seed-word">
                                <span class="seed-word-number">${i + 1}.</span>
                                <span class="seed-word-text">${word}</span>
                            </div>
                        `).join('')}
                    </div>
                    <button class="btn-secondary" onclick="navigator.clipboard.writeText('${this.seed}').then(() => alert('Copied to clipboard!'))">
                        📋 Copy to Clipboard
                    </button>
                </div>
                <div class="modal-footer">
                    <button class="btn-primary" onclick="this.closest('.modal-overlay')">Done</button>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
    }

    /** Get the user's public spend key as a 0x-prefixed hex string (bytes32)
     */
    getPublicSpendKeyHex() {
        if (!this.keySet) {
            throw new Error('Agent not initialized');
        }
        return '0x' + Array.from(this.keySet.publicSpendKey)
            .map(b => b.toString(16).padStart(2, '0'))
            .join('');
    }

    /** Get the user's public view key as a 0x-prefixed hex string (bytes32)
     */
    getPublicViewKeyHex() {
        if (!this.keySet) {
            throw new Error('Agent not initialized');
        }
        return '0x' + Array.from(this.keySet.publicViewKey)
            .map(b => b.toString(16).padStart(2, '0'))
            .join('');
    }

    /** Get the key set
     */
    getKeySet() {
        if (!this.keySet) {
            throw new Error('Agent not initialized');
        }
        return this.keySet;
    }

    /** Get Monero primary address
     */
    getMoneroAddress() {
        if (!this.moneroWallet) {
            throw new Error('Monero wallet not initialized');
        }
        return this.moneroWallet.primaryAddress;
    }

    /** Get Monero wallet balance
     */
    async getMoneroBalance() {
        if (!this.moneroWallet) {
            throw new Error('Monero wallet not initialized');
        }
        return await this.moneroWallet.getBalance();
    }

    /** Send Monero transaction
     */
    async sendMonero(destination, amount) {
        if (!this.moneroWallet) {
            throw new Error('Monero wallet not initialized');
        }
        return await this.moneroWallet.sendTransaction(destination, amount);
    }

    /** Scan Monero chain for PTLC
     */
    async scanForPTLC(secretHash) {
        if (!this.moneroWallet) {
            throw new Error('Monero wallet not initialized');
        }
        return await this.moneroWallet.scanForPTLC(secretHash);
    }

    /** Claim PTLC on Monero chain
     */
    async claimPTLC(ptlc, secret) {
        if (!this.moneroWallet) {
            throw new Error('Monero wallet not initialized');
        }
        return await this.moneroWallet.claimPTLC(ptlc, secret);
    }

    /** Get the swap secret
     */
    getSecret() {
        if (!this.secret) {
            throw new Error('Agent not initialized');
        }
        return this.secret;
    }

    /** Get the commitment
     */
    getCommitment() {
        if (!this.commitment) {
            throw new Error('Agent not initialized');
        }
        return this.commitment;
    }

    /** Get the user's private view key as hex string
     * Used for burn flow to show view key alongside shared Monero address
     */
    getPrivateViewKeyHex() {
        if (!this.keySet) {
            throw new Error('Agent not initialized');
        }
        return '0x' + this.keySet.privateViewKey.toString(16).padStart(64, '0');
    }

    /** Reset the agent
     */
    reset() {
        this.secret = null;
        this.commitment = null;
        this.moneroWallet = null;
        this.isInitialized = false;
    }

    /** Resume from existing seed phrase (for recovery)
     */
    async resumeFromSeed(seed) {
        this.seed = seed;
        this.keySet = createKeySet(seed);
        this.secret = this.keySet.secret;
        this.commitment = this.keySet.commitment;
        await this.initializeMoneroWallet();
        this.isInitialized = true;
        
        return {
            secret: this.secret,
            commitment: this.commitment,
            moneroAddress: this.getMoneroAddress(),
            publicSpendKey: this.keySet.publicSpendKey,
            publicViewKey: this.keySet.publicViewKey
        };
    }
}

// Singleton instance
let agentInstance = null;

/** Get or create Phantom Agent instance */
export function getPhantomAgent() {
    if (!agentInstance) {
        agentInstance = new PhantomAgent();
    }
    return agentInstance;
}

/** Reset Phantom Agent instance */
export function resetPhantomAgent() {
    if (agentInstance) {
        agentInstance.reset();
    }
    agentInstance = null;
}