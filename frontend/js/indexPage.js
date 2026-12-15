/* ambient threads — hero only, dim + slow */
(function(){
  const cv=document.getElementById('gl'), gl=cv.getContext('webgl',{alpha:true,antialias:false});
  if(!gl)return;
  const reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
  const vs=`attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}`;
  const fs=`precision highp float;uniform vec2 u_res;uniform float u_time;uniform float u_m;
    float h(float n){return fract(sin(n)*43758.5453);}
    void main(){vec2 uv=gl_FragCoord.xy/u_res.xy;float t=u_time*u_m;float glow=0.;
      const int N=11;
      for(int i=0;i<N;i++){float fi=float(i);float s=fi*1.37;float yb=(fi+0.5)/float(N);
        float a=0.03+0.04*h(s);float f=1.3+2.2*h(s+1.);float sp=0.08+0.2*h(s+2.);float ph=s*6.28;
        float y=yb+a*sin(uv.x*f*3.14+t*sp+ph);float d=abs(uv.y-y);
        glow+=(0.0014/(d+0.0011))*(0.4+0.5*h(s+3.));}
      vec3 o=vec3(1.,0.42,0.1);vec3 te=vec3(0.18,0.9,0.77);
      vec3 c=mix(o,te,smoothstep(0.1,0.9,uv.x))*glow*0.34;
      gl_FragColor=vec4(c,1.0);}`;
  function sh(t,src){const s=gl.createShader(t);gl.shaderSource(s,src);gl.compileShader(s);return s;}
  const pr=gl.createProgram();gl.attachShader(pr,sh(gl.VERTEX_SHADER,vs));gl.attachShader(pr,sh(gl.FRAGMENT_SHADER,fs));
  gl.linkProgram(pr);gl.useProgram(pr);
  const b=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,b);
  gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),gl.STATIC_DRAW);
  const l=gl.getAttribLocation(pr,'p');gl.enableVertexAttribArray(l);gl.vertexAttribPointer(l,2,gl.FLOAT,false,0,0);
  const uR=gl.getUniformLocation(pr,'u_res'),uT=gl.getUniformLocation(pr,'u_time'),uM=gl.getUniformLocation(pr,'u_m');
  gl.uniform1f(uM,reduce?0:1);
  function rz(){const dpr=Math.min(devicePixelRatio||1,1.5);const r=cv.getBoundingClientRect();
    cv.width=r.width*dpr;cv.height=r.height*dpr;gl.viewport(0,0,cv.width,cv.height);gl.uniform2f(uR,cv.width,cv.height);}
  addEventListener('resize',rz);rz();
  const t0=performance.now();
  (function f(){gl.uniform1f(uT,(performance.now()-t0)/1000);gl.drawArrays(gl.TRIANGLES,0,3);
    if(!reduce)requestAnimationFrame(f);})();
})();

/* copy contract address */
function copyAddr(btn){
  const a=btn.closest('.ctr').querySelector('.addr').dataset.addr;
  navigator.clipboard.writeText(a).then(()=>{
    const old=btn.textContent;btn.textContent='Copied ✓';btn.style.color='var(--teal)';
    setTimeout(()=>{btn.textContent=old;btn.style.color='';},1400);
  }).catch(()=>{});
}

/* Sequence diagrams: tab switching + SVG render */
(function(){
  var diagrams=[
    {
      desc:"User swaps XMR for wsXMR through an atomic key-reveal swap. Mint execution itself does not depend on a price feed: the LP provides Ed25519 public keys for a shared Monero address (view = user's key, spend = user + LP), the user sends XMR there, and the LP attests the deposit with setMintReady. Collateral requirements for new risk are market-priced by the protocol's endogenous multi-window pool oracle when sufficient liquidity exists, with conservative static floors as fallback. The user then reveals their secret on-chain (verified with Ed25519 — the same curve Monero uses) to mint wsXMR minus a configurable fee; that reveal also gives the LP the full spend key to sweep the deposit. The user posts a griefing deposit in the chain's gas token; LP collateral is only locked at setMintReady — never before. If the LP keys but never sets ready, the mint times out to KEY_CANCELLED: the deposit is parked, the LP can claim it by revealing their lpSecret (which also lets the user sweep their XMR back), or the user reclaims it after the claim window. If the user doesn't finalize after READY, the mint enters EXPIRED_READY — the LP can claim the deposit by revealing their secret, or if they don't, anyone can sweep the deposit back to the user.",
      tags:["Market-priced insurance threshold","2-of-2 shared-key model","Ed25519 verify","Griefing deposit","Collateral locks at setMintReady","~1h timeout","KEY_CANCELLED / EXPIRED_READY lifecycle"],
      actors:[
        {name:"User",color:"xmr"},
        {name:"Monero",color:"gray"},
        {name:"VaultManager",color:"teal"},
        {name:"LP",color:"xmr"}
      ],
      messages:[
        {from:0,to:2,label:"initiateMint(amt, commitment, pubkey) + gas-token deposit",type:"call"},
        {from:2,to:2,label:"check capacity: market-priced collateral requirement \u2264 free collateral",type:"note"},
        {from:3,to:2,label:"provideLPKey(spendKey, viewKey, commitment)",type:"call"},
        {from:2,to:2,label:"reserve pendingDebt, status: KEY_PROVIDED (no collateral locked)",type:"note"},
        {from:0,to:1,label:"send XMR to 2-of-2 deposit (view=userPub)",type:"call"},
        {from:3,to:1,label:"scan deposit with view key (lpSecret)",type:"call"},
        {from:3,to:2,label:"setMintReady() \u2014 LP attests deposit",type:"call"},
        {from:2,to:2,label:"lock par\u00d7110% key bond at threshold, status: READY",type:"note"},
        {from:0,to:2,label:"revealSecret(secret) \u2014 user reveals",type:"call"},
        {from:2,to:2,label:"Ed25519: verify secret\u00b7G = commitment, status: SECRET_REVEALED",type:"note"},
        {from:2,to:2,label:"finalizeMint() \u2014 anyone calls",type:"call"},
        {from:2,to:0,label:"mint wsXMR (amt \u2212 fee)",type:"return"},
        {from:2,to:3,label:"mint fee wsXMR to LP",type:"return"},
        {from:3,to:1,label:"sweep deposit (userSecret + lpSecret)",type:"call"},
        {from:2,to:0,label:"refund griefing deposit (pendingReturns)",type:"effect"},
        {from:2,to:2,label:"release locked collateral to vault",type:"note"},
        {from:2,to:2,label:"\u26a0 LP keys but never sets ready: cancelMint \u2192 KEY_CANCELLED, deposit parked \u2192 LP claims via abandonKeyProvidedMint (reveals lpSecret) or user reclaims via reclaimParkedDeposit",type:"note"},
        {from:2,to:2,label:"\u26a0 If user doesn't finalize: EXPIRED_READY \u2192 LP claims deposit or sweep to user",type:"note"}
      ]
    },
    {
      desc:"User burns wsXMR to receive XMR through the reverse atomic swap. Each burn derives a unique Ed25519 keypair from the user's seed (per-burn key derivation) so revealing one burn's secret doesn't compromise others. The contract locks proportional par collateral at the vault's declared threshold plus the LP's burn reward, and burns wsXMR. The LP sends XMR to a shared 2-of-2 burn address (view = user's key, spend = user + LP) and commits a secret hash; the user scans the address with their own view key and confirms the lock on-chain, binding both parties. The LP then reveals their secret on-chain via finalizeBurn — verified with Ed25519 — which settles the burn, releases the locked collateral, and queues the burn reward to the user in collateral; that reveal also gives the user the full spend key to sweep the shared XMR. If the LP fails to reveal after COMMITTED, the user can claim slashed collateral (par + reward) after a grace period. If the LP never proposes (REQUESTED timeout), the user can abort to recover wsXMR or force-settle for par value in collateral. If the LP proposed but didn't follow through (PROPOSED timeout), the user calls resolveDeclinedProposal with their per-burn userSecret (private spend key) to restore wsXMR — the userSecret is emitted on-chain, allowing the LP to combine it with their own secret to sweep the shared XMR back to their wallet.",
      tags:["Par collateral lock at threshold","2-of-2 shared-key model","Ed25519 verify","Per-burn key derivation","Burn reward","Slashing","Abort/force-settle","On-chain secret reveal for recovery"],
      actors:[
        {name:"User",color:"xmr"},
        {name:"Monero",color:"gray"},
        {name:"VaultManager",color:"teal"},
        {name:"LP",color:"xmr"}
      ],
      messages:[
        {from:0,to:2,label:"requestBurn(amt, vault, commitment, per-burn keys)",type:"call"},
        {from:2,to:2,label:"keys derived: user_priv_i = H(seed || nonce)",type:"note"},
        {from:2,to:2,label:"lock proportional par collateral at threshold (+ reward), burn wsXMR, reduce debt",type:"note"},
        {from:3,to:1,label:"send XMR to 2-of-2 burn address (view=userView)",type:"call"},
        {from:3,to:2,label:"proposeHash(secretHash, LP keys)",type:"call"},
        {from:0,to:1,label:"scan burn address (own view key)",type:"call"},
        {from:0,to:2,label:"confirmMoneroLock()",type:"call"},
        {from:2,to:2,label:"start slashing timer (COMMITTED)",type:"note"},
        {from:3,to:2,label:"finalizeBurn(secret) \u2014 LP reveals lpSecret",type:"call"},
        {from:2,to:2,label:"Ed25519: verify secret\u00b7G = secretHash",type:"note"},
        {from:2,to:2,label:"unlock collateral in vault, deduct reward",type:"note"},
        {from:2,to:3,label:"collateral stays in vault",type:"effect"},
        {from:2,to:0,label:"burn reward queued (collateral, pendingReturns)",type:"effect"},
        {from:0,to:1,label:"sweep shared XMR (userSecret + lpSecret)",type:"call"},
        {from:2,to:2,label:"⚠ LP doesn't finalize (COMMITTED timeout): claimSlashedCollateral(requestId, userSecret) → par to user, userSecret revealed → LP sweeps shared XMR",type:"note"},
        {from:2,to:2,label:"⚠ LP never proposes (REQUESTED timeout): abortBurn → restore wsXMR, or forceSettleBurn → par in collateral",type:"note"},
        {from:2,to:2,label:"⚠ LP proposes but doesn't lock (PROPOSED timeout): user calls resolveDeclinedProposal(requestId, userSecret)",type:"note"},
        {from:2,to:2,label:"VM verifies compressPoint(userSecret·G) = userPublicKey, emits BurnProposalDeclined(requestId, userSecret)",type:"note"},
        {from:2,to:2,label:"⚠ User gone entirely: LP calls abandonProposedBurn → collateral released; wsXMR stays claimable only via resolveDeclinedProposal (user reveal → LP sweeps XMR)",type:"note"},
        {from:3,to:1,label:"LP sweeps shared XMR (userSecret + lpSecret → full spend key)",type:"call"}
      ]
    },
    {
      desc:"Co-LPs provide wsXMR that is paired with the LP vault's idle collateral into a full-range canonical liquidity position. That liquidity supports trading and, after conservative haircuts and activation gates, the market oracle's manipulation-resistance measurement. Trading fees in both tokens are split 50/50 between the user and LP. Principal unwinds along asset legs: the user receives the position's current wsXMR inventory and the LP receives the collateral inventory. That wsXMR amount changes as the pool trades — it is not a fixed-principal guarantee. Either party can unwind the position. Mint fees are separate and go entirely to the primary LP.",
      tags:["Co-LP provides wsXMR","Full-range canonical liquidity","Oracle-security input","Asset-leg principal","50/50 fee split"],
      actors:[
        {name:"Primary LP",color:"xmr"},
        {name:"VaultManager",color:"teal"},
        {name:"Co-LP",color:"xmr"},
        {name:"Market",color:"gray"}
      ],
      messages:[
        {from:0,to:1,label:"createVault() + depositCollateral()",type:"call"},
        {from:2,to:1,label:"requestCoLP(vault, wsxmrAmount, deadline)",type:"call"},
        {from:0,to:1,label:"fulfillCoLP(requestId, collateralLeg, refTick)",type:"call"},
        {from:1,to:1,label:"pair vault collateral + Co-LP wsXMR",type:"note"},
        {from:1,to:3,label:"mint full-range canonical position",type:"call"},
        {from:3,to:1,label:"position id, liquidity, amounts",type:"return"},
        {from:1,to:1,label:"trading fees accrue in position",type:"note"},
        {from:0,to:1,label:"collectCoLPFees(position)",type:"call"},
        {from:1,to:3,label:"collect accrued fees",type:"call"},
        {from:3,to:1,label:"accrued collateral + wsXMR fees",type:"return"},
        {from:1,to:0,label:"50% of both fee tokens \u2192 vault (pendingReturns)",type:"effect"},
        {from:1,to:2,label:"50% of both fee tokens \u2192 Co-LP (pendingReturns)",type:"effect"},
        {from:2,to:1,label:"unwindCoLP(position)",type:"call"}
      ]
    },
    {
      flow:true,
      desc:"WrapSynth does not use Chainlink, Pyth, or a trusted price operator. It watches the wsXMR/collateral market on each deployment. When that market has enough sustained liquidity, its time-averaged prices help decide minting requirements and liquidation challenges. If the evidence is weak, the protocol falls back to conservative static limits. The oracle never sells collateral: public auctions determine execution prices.",
      more:'<details class="seq-details"><summary>Technical details: windows, activation, and attack resistance</summary><p>Exact windows and activation parameters are deployment-specific. EVM deployments currently sample 2h/6h/24h V3 pool observations; Solana uses configured windows in its program-owned market.</p><ul><li>Minting uses the highest active window at 150% coverage; liquidation uses the lowest active window at 120%.</li><li>Only protocol-recognized full-range liquidity receives oracle-security credit, after a conservative haircut for circular or attacker-controlled liquidity.</li><li>Activation requires sustained liquidity and depth, broad agreement across price windows, and enough manipulation cost relative to permitted system risk.</li><li>If liquidity disappears, history is incomplete, or windows diverge, the engine degrades or fails closed; minting falls back to static floors and bootstrap caps.</li><li>Endogenous pricing removes trusted feed operators, but manipulation is made costly, not impossible; security still depends on sustained liquidity and open-market defense.</li></ul></details>',
      tags:["No trusted price operator","Market-priced risk gates","Auction-priced execution"]
    },
    {
      desc:"When the endogenous market engine is active, kick() is objectively gated: the vault must be below market-priced liquidation coverage. Before activation, a bonded permissionless challenge remains. The LP's grace cancel works only if depositing collateral or repaying debt restores effective coverage. After grace, in-flight burns settle and co-LP unwinds; the Dutch offer then ascends from 5% toward 100% of offered collateral. A bid() pays the vault's full wsXMR debt and receives the current X(t)% — the auction, never the TWAP, discovers the collateral execution price. In fallback mode a clearing X* at or below 80% classifies the kick as wrongful and pays the bond to the LP. If nobody bids, the vault freezes (never drains): one reauction can retry discovery, and backstopVault lets a healthy LP assume the debt + collateral as the manual escape.",
      tags:["Endogenous trigger when active","Bonded fallback challenge","Coverage-restoring grace cancel","Dutch offer 5% \u2192 100%","Freeze, never drain","Reauction + backstop escape"],
      actors:[
        {name:"Kicker",color:"xmr"},
        {name:"VaultManager",color:"teal"},
        {name:"LP",color:"xmr"},
        {name:"Bidder",color:"gray"}
      ],
      messages:[
        {from:0,to:1,label:"kick(vault) + bond",type:"call"},
        {from:1,to:1,label:"GRACE: deposit/repay cancels only if coverage is restored",type:"note"},
        {from:1,to:1,label:"settle in-flight burns + unwind co-LP at auction open",type:"note"},
        {from:1,to:1,label:"auction opens: X(t) ascends 5% \u2192 100%",type:"note"},
        {from:3,to:1,label:"bid(vault) \u2014 pays full wsXMR debt",type:"call"},
        {from:1,to:3,label:"X(t)% of offered collateral",type:"return"},
        {from:1,to:0,label:"kicker bond + chip (fallback: bond \u2192 LP if X* \u2264 80% wrongful)",type:"effect"},
        {from:1,to:1,label:"no bid: vault FROZEN (bond back to kicker)",type:"note"},
        {from:2,to:1,label:"reauction() once, or backstopVault() absorbs debt + collateral",type:"call"},
        {from:1,to:1,label:"frozen vault: only rescue paths until debt repaid in full",type:"note"}
      ]
    }
  ];

  function cf(c){return c==='xmr'?'#ff7a3d':c==='teal'?'#3efce0':'#a8a8c0'}

  function wrapNote(label,maxChars){
    var lines=[];
    var words=label.split(' '),cur='';
    for(var wi=0;wi<words.length;wi++){
      if((cur+(cur?' ':'')+words[wi]).length>maxChars){lines.push(cur);cur=words[wi]}
      else{cur=cur?(cur+' '+words[wi]):words[wi]}
    }
    if(cur)lines.push(cur);
    return lines;
  }

  function renderOracleFlow(){
    function step(num,title,body,note,color){
      return '<div class="oracle-card '+color+'">'
        +'<div class="oracle-card-head"><span class="oracle-num">'+num+'</span><span class="oracle-title">'+title+'</span></div>'
        +'<div class="oracle-body">'+body+'</div>'
        +'<div class="oracle-note">'+note+'</div>'
        +'</div>';
    }
    var arrow='<div class="oracle-arrow" aria-hidden="true">→</div>';
    return '<div class="oracle-flow">'
      +'<div class="oracle-input-row">'
      +step('1','Pool activity','Trades and eligible full-range liquidity','The protocol watches its own wsXMR/collateral market.','xmr')
      +arrow
      +step('2','Market history','Price and liquidity across multiple time windows','Exact windows are deployment-specific.','teal')
      +arrow
      +step('3','Safety check','Is there enough reliable market evidence?','Deeper, persistent liquidity is harder to manipulate.','teal')
      +'</div>'
      +'<div class="oracle-split" aria-hidden="true"><i></i><i></i><i></i></div>'
      +'<div class="oracle-branches">'
      +'<div class="oracle-branch"><div class="oracle-branch-label">Strong evidence → minting</div><div class="oracle-branch-stack">'
      +step('4A','Minting rule','Use the highest time-averaged price; new mints need at least 150% collateral backing.','Pushing the pool price down cannot make minting easier.','xmr')
      +'</div></div>'
      +'<div class="oracle-branch"><div class="oracle-branch-label">Strong evidence → vault health</div><div class="oracle-branch-stack">'
      +step('4B','Liquidation check','Use the lowest time-averaged price; vaults below 120% collateral backing can be challenged.','A brief price spike cannot put a healthy vault up for liquidation.','xmr')
      +'<div class="oracle-down">if the vault does not recover ↓</div>'
      +step('5','Collateral auction','Bidders set the actual collateral sale price','The oracle only opens the challenge; it never prices the sale.','teal')
      +'</div></div>'
      +'<div class="oracle-branch"><div class="oracle-branch-label warn">Weak evidence → fallback</div><div class="oracle-branch-stack">'
      +step('!','Fallback safety mode','Fixed floors and bootstrap caps','Use conservative fixed limits rather than an untrusted market price.','amber')
      +'</div></div>'
      +'</div>'
      +'<div class="oracle-principle"><b>Gatekeeper, not seller.</b> The oracle can tighten minting rules or allow a liquidation challenge; it never sells collateral or sets the sale price.</div>'
      +'</div>';
  }

  function renderSVG(d,di){
    var aw=120,ah=34,gap=178,msgH=42,minNoteH=42,notePad=12,top=56,bot=28,pad=22;
    var n=d.actors.length;
    var w=(n-1)*gap+aw+pad*2;
    function ax(i){return pad+i*gap+aw/2}
    function mkId(c){return c==='xmr'?'sx'+di:c==='teal'?'st'+di:'sg'+di}

    var maxW=240,maxChars=Math.floor((maxW-20)/6.2);

    var rowHeights=d.messages.map(function(m){
      if(m.type==='note'){
        var lines=wrapNote(m.label,maxChars);
        var nh=18*lines.length+8+notePad;
        return Math.max(nh,minNoteH);
      }
      return msgH;
    });
    var cumH=[0];
    for(var ri=0;ri<rowHeights.length;ri++){cumH[ri+1]=cumH[ri]+rowHeights[ri]}
    var h=top+cumH[rowHeights.length]+bot;

    var s='<svg viewBox="0 0 '+w+' '+h+'" xmlns="http://www.w3.org/2000/svg" style="font-family:Inter,sans-serif">';
    s+='<defs>';
    s+='<marker id="sx'+di+'" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 z" fill="#ff7a3d"/></marker>';
    s+='<marker id="st'+di+'" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 z" fill="#3efce0"/></marker>';
    s+='<marker id="sg'+di+'" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 z" fill="#a8a8c0"/></marker>';
    s+='</defs>';

    d.actors.forEach(function(a,i){
      var x=ax(i),c=cf(a.color);
      s+='<rect x="'+(x-aw/2)+'" y="14" width="'+aw+'" height="'+ah+'" rx="7" fill="#161621" stroke="'+c+'" stroke-width="1.5" opacity="0.95"/>';
      s+='<text x="'+x+'" y="35" text-anchor="middle" fill="'+c+'" font-family="Plus Jakarta Sans" font-weight="600" font-size="12">'+a.name+'</text>';
      s+='<line x1="'+x+'" y1="'+(14+ah)+'" x2="'+x+'" y2="'+(h-8)+'" stroke="'+c+'" stroke-width="1" stroke-dasharray="2 6" opacity="0.2"/>';
    });

    d.messages.forEach(function(m,i){
      var y=top+cumH[i]+rowHeights[i]/2;
      var fx=ax(m.from);

      s+='<text x="'+(pad-6)+'" y="'+(y+3)+'" text-anchor="end" fill="#686880" font-family="JetBrains Mono" font-size="10">'+(i+1)+'</text>';

      if(m.type==='note'){
        var lines=wrapNote(m.label,maxChars);
        var nw=Math.max(Math.max.apply(null,lines.map(function(l){return l.length}))*6.2+20,90);
        var nh=18*lines.length+8;
        var nx=fx+10;
        var nc=cf(d.actors[m.from].color);
        s+='<rect x="'+nx+'" y="'+(y-nh/2)+'" width="'+nw+'" height="'+nh+'" rx="5" fill="rgba(255,255,255,0.04)" stroke="'+nc+'" stroke-width="1" opacity="0.5"/>';
        lines.forEach(function(l,li){
          var ly=y-(nh/2)+14+li*18;
          s+='<text x="'+(nx+nw/2)+'" y="'+ly+'" text-anchor="middle" fill="#a8a8c0" font-size="11">'+l+'</text>';
        });
      } else {
        var tx=ax(m.to);
        var ac=d.actors[m.from].color;
        var c=cf(ac);
        var mid=mkId(ac);
        var dashStyle='';
        if(m.type==='return'){dashStyle=' stroke-dasharray="6 4"'}
        else if(m.type==='effect'){dashStyle=' stroke-dasharray="2 3"'}
        s+='<line x1="'+fx+'" y1="'+y+'" x2="'+tx+'" y2="'+y+'" stroke="'+c+'" stroke-width="1.5"'+dashStyle+' marker-end="url(#'+mid+')"/>';
        var mx=(fx+tx)/2;
        s+='<text x="'+mx+'" y="'+(y-6)+'" text-anchor="middle" fill="#a8a8c0" font-size="11">'+m.label+'</text>';
      }
    });

    s+='</svg>';
    return s;
  }

  var container=document.getElementById('seq-panels');
  if(!container)return;
  diagrams.forEach(function(d,i){
    var panel=document.createElement('div');
    panel.className='seq-panel'+(i===0?' active':'');
    var visual=d.flow?renderOracleFlow():renderSVG(d,i);
    panel.innerHTML='<div class="seq-card">'
      +'<div class="seq-diagram">'+visual+'</div>'
      +'<div class="seq-desc">'+d.desc+'</div>'
      +(d.more||'')
      +'<div class="seq-tags">'+d.tags.map(function(t){return '<span class="seq-tag">'+t+'</span>'}).join('')+'</div>'
      +'</div>';
    container.appendChild(panel);
  });

  var tabs=document.querySelectorAll('.seq-tab');
  var panels=container.querySelectorAll('.seq-panel');
  tabs.forEach(function(tab){
    tab.addEventListener('click',function(){
      var idx=parseInt(tab.dataset.seq);
      tabs.forEach(function(t,j){t.classList.toggle('active',j===idx)});
      panels.forEach(function(p,j){p.classList.toggle('active',j===idx)});
    });
  });
})();

/* Timeline: click node to expand panel + auto-advance every 15s */
(function(){
  var nodes=document.querySelectorAll('.tl-node');
  var panels=document.querySelectorAll('.tl-panel');
  if(!nodes.length)return;
  var current=0,userInteracted=false,autoTimer=null,resumeTimer=null;
  var reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;

  function activate(i){
    current=i;
    nodes.forEach(function(n,j){n.classList.toggle('active',j===i)});
    panels.forEach(function(p,j){p.classList.toggle('active',j===i)});
  }
  function startAuto(){
    if(reduce)return;
    stopAuto();
    autoTimer=setInterval(function(){
      if(userInteracted)return;
      activate((current+1)%nodes.length);
    },15000);
  }
  function stopAuto(){if(autoTimer){clearInterval(autoTimer);autoTimer=null;}}
  function pauseAuto(){
    userInteracted=true;
    stopAuto();
    if(resumeTimer)clearTimeout(resumeTimer);
    resumeTimer=setTimeout(function(){userInteracted=false;startAuto();},30000);
  }

  nodes.forEach(function(n,i){
    n.addEventListener('click',function(){
      pauseAuto();
      if(n.classList.contains('active')){
        n.classList.remove('active');
        panels[i].classList.remove('active');
      }else{
        activate(i);
      }
    });
  });

  /* open first node by default */
  nodes[0].classList.add('active');
  panels[0].classList.add('active');
  startAuto();
})();

function copyDonateAddr(){
  const addr=document.getElementById('donate-addr').textContent.trim();
  navigator.clipboard.writeText(addr).then(()=>{
    const btn=document.getElementById('donate-copy');
    const txt=document.getElementById('donate-copy-text');
    btn.classList.add('copied');
    txt.textContent='Copied!';
    setTimeout(()=>{btn.classList.remove('copied');txt.textContent='Copy';},2000);
  }).catch(()=>{
    const ta=document.createElement('textarea');
    ta.value=addr;document.body.appendChild(ta);ta.select();
    document.execCommand('copy');document.body.removeChild(ta);
    const btn=document.getElementById('donate-copy');
    const txt=document.getElementById('donate-copy-text');
    btn.classList.add('copied');txt.textContent='Copied!';
    setTimeout(()=>{btn.classList.remove('copied');txt.textContent='Copy';},2000);
  });
}
document.getElementById('donate-copy')?.addEventListener('click', copyDonateAddr);
