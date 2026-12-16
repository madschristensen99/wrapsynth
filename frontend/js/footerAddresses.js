const { bootChain } = await import('./chainPicker.js?v=3.95');
  const { getActiveChain, CONTRACTS } = await import('./config.js?v=3.98');
  const key = await bootChain();
  if (key) {
    const explorer = getActiveChain().explorer;
    const short = a => a ? `${a.slice(0,6)}…${a.slice(-4)}` : '';
    const wsxmr = document.getElementById('addr-link-wsxmr');
    const hub = document.getElementById('addr-link-hub');
    const router = document.getElementById('addr-link-router');
    if (wsxmr && CONTRACTS.wsxmrToken) { wsxmr.textContent = short(CONTRACTS.wsxmrToken); wsxmr.href = `${explorer}/token/${CONTRACTS.wsxmrToken}`; }
    if (hub && CONTRACTS.hub) { hub.textContent = short(CONTRACTS.hub); hub.href = `${explorer}/address/${CONTRACTS.hub}`; }
    if (router && CONTRACTS.liquidityRouter) { router.textContent = short(CONTRACTS.liquidityRouter); router.href = `${explorer}/address/${CONTRACTS.liquidityRouter}`; }
  }
