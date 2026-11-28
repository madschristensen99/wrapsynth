import { chromium } from 'playwright';
const b = await chromium.launch();
const p = await b.newPage();
const errs=[];
p.on('pageerror', e => errs.push(e.message.slice(0,120)));
await p.goto('http://localhost:8000/app.html?chain=solana', {waitUntil:'networkidle', timeout:60000}).catch(()=>{});
await p.waitForTimeout(12000);
const info = await p.evaluate(() => ({
  topMetaGone: !document.getElementById('sol-program-link'),
  labs: [...document.querySelectorAll('#app-addrs .lab')].map(l=>l.textContent),
  links: [...document.querySelectorAll('#app-addrs a')].map(a=>a.textContent.trim().slice(0,20)+' → '+a.href.slice(0,80)),
}));
console.log(JSON.stringify(info,null,1));
console.log('ERRS:', JSON.stringify(errs.slice(0,4)));
await b.close();
