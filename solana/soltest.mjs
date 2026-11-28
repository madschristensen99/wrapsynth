import { chromium } from 'playwright';
const b = await chromium.launch();
const p = await b.newPage();
const errs=[];
p.on('pageerror', e => errs.push(e.message.slice(0,150)));
await p.addInitScript(async () => {
  const sdk = await import('/js/solana/sdk.js?v=3');
  const kp = sdk.web3.Keypair.generate();
  window.solana = { isPhantom:true, publicKey:kp.publicKey,
    connect: async()=>({publicKey:kp.publicKey}), disconnect:async()=>{},
    signTransaction: async tx=>{tx.partialSign(kp);return tx;},
    signAllTransactions: async txs=>txs.map(t=>{t.partialSign(kp);return t;}) };
});
await p.goto('http://localhost:8000/app.html?chain=solana', {waitUntil:'networkidle', timeout:60000}).catch(()=>errs.push('NAV'));
await p.waitForTimeout(18000);
for (const t of ['burn','colp','lp','mint']) {
  await p.click(`#sol-tabs .tab[data-sol-tab="${t}"]`, {timeout:5000}).then(()=>console.log('clicked',t)).catch(e=>console.log('FAIL',t,e.message.slice(0,80)));
  await p.waitForTimeout(700);
}
const after = await p.evaluate(() => ({
  activePanel: document.querySelector('[data-sol-panel]:not(.hidden)')?.id,
  mintVisible: !document.getElementById('sol-panel-mint')?.classList.contains('hidden'),
  lpManage: document.getElementById('sol-lp-manage')?.classList.contains('hidden'),
  withdrawBtn: document.getElementById('withdraw-returns-btn')?.classList.contains('hidden'),
  burnBal: document.getElementById('sol-burn-balance')?.textContent,
}));
console.log(JSON.stringify(after));
console.log('ERRS:', JSON.stringify(errs.slice(0,6)));
await b.close();
