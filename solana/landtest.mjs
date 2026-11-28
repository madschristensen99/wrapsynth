import { chromium } from 'playwright';
const b = await chromium.launch();
const p = await b.newPage();
let gpa=0;
p.on('request', r => { if((r.postData()||'').includes('getProgramAccounts')) gpa++; });
p.on('pageerror', e => console.log('ERR:', e.message.slice(0,120)));
await p.goto('http://localhost:8000/index.html', {waitUntil:'networkidle', timeout:60000}).catch(()=>{});
await p.waitForTimeout(15000);
const info = await p.evaluate(() => ({
  solCard: document.getElementById('cchain-solana')?.textContent?.replace(/\s+/g,' ').slice(0,200),
  cav: document.getElementById('cav-solana')?.textContent,
  ctv: document.getElementById('ctv-solana')?.textContent,
  cs: document.getElementById('cs-solana')?.textContent,
}));
console.log('GPA:', gpa);
console.log(JSON.stringify(info,null,1));
await b.close();
