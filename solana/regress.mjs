import { chromium } from 'playwright';
const b = await chromium.launch();
for (const chain of ['bnb','base']) {
  const p = await b.newPage();
  const errs=[];
  p.on('pageerror', e => errs.push(e.message.slice(0,120)));
  await p.goto(`http://localhost:8000/app.html?chain=${chain}`, {waitUntil:'networkidle', timeout:60000}).catch(()=>errs.push('NAV'));
  await p.waitForTimeout(10000);
  const info = await p.evaluate(() => ({
    solPanel: !!document.getElementById('solana-panel'),
    mintTab: !!document.getElementById('tab-mint') && !document.getElementById('tab-mint').closest('.hidden'),
    mintPanelVisible: !document.getElementById('mint-panel')?.classList.contains('hidden'),
  }));
  console.log(chain, JSON.stringify(info), 'errs:', JSON.stringify(errs.slice(0,4)));
  await p.close();
}
await b.close();
