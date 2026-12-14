// main.js — app boot. WrapSynth is a Solana-only deployment: the EVM
// integration is a parked legacy reference (see repository README) and none
// of its wallet/flow code loads here. Boot resolves the active chain (always
// Solana), renders the static chain label, and hands the workspace to the
// Solana app module (Phantom + Anchor/web3.js).

import { bootChain, initChainPicker } from './chainPicker.js?v=3.95';

async function init() {
    console.log('[INIT] Wrapsynth initializing (solana)…');

    const chainKey = await bootChain();
    if (!chainKey) {
        console.error('[INIT] no deployment manifests found');
        const el = document.getElementById('chain-select');
        if (el) el.replaceWith(Object.assign(document.createElement('div'), { textContent: 'No deployment configured' }));
        return;
    }
    await initChainPicker(document.getElementById('chain-select'));

    const { initSolanaWorkspace } = await import('./solana/solanaApp.js?v=3.97');
    await initSolanaWorkspace();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
