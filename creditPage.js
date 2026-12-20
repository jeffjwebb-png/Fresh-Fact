const crypto=require('node:crypto');
function buildCreditPage({available,mode,nonce}) {
  mode=['live','sandbox'].includes(mode)?mode:'unconfigured';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>FreshFact credits</title><meta name="robots" content="noindex,follow">
<style nonce="${nonce}">:root{font-family:system-ui;color-scheme:light dark}body{max-width:760px;margin:auto;padding:24px;line-height:1.6}section{border:1px solid #8886;padding:20px;border-radius:12px;margin:20px 0}button,input{font:inherit;padding:12px;border-radius:8px}button{cursor:pointer;margin:6px}input[type=url],input[type=password]{box-sizing:border-box;width:100%}pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:400px;overflow:auto}#status{font-weight:650}small{display:block}button:disabled{opacity:.5;cursor:default}</style></head>
<body><a href="/">FreshFact</a><h1>Buy credits. Use them when you need them.</h1>
<p>200 credits for $5, or 500 for $10. One Evidence Receipt costs 1 credit; Verify and Wikipedia Research cost 2 credits when available. Credits have no scheduled expiration. Failed source retrievals cost no credits.</p>
${mode==='sandbox'?'<p><strong>Test checkout — sandbox payments only.</strong></p>':''}
${!available?'<p><strong>Credit checkout is being prepared. Purchases are unavailable; no payment can be started.</strong></p>':''}
<p id="status" role="status" aria-live="polite">${available?'Create or restore a credit key to begin.':'Checkout is not enabled yet.'}</p>
<section><h2>Your credits</h2><p>Balance: <strong id="balance">—</strong></p>
<p>Your private credit key gives access to your balance. Save a backup before paying. Restore it on another device to use the same credits. Anyone with the key can spend them. There is no email or password recovery.</p>
<button id="create" ${!available?'disabled':''}>Create credit key</button><button id="backup" disabled>Download key backup</button>
<label for="restore">Restore an existing credit key</label><input type="password" id="restore" autocomplete="off" spellcheck="false"><button id="restore-button" ${!available?'disabled':''}>Restore key</button>
<label><input id="saved" type="checkbox"> I have saved a private copy of my credit key.</label></section>
<section><h2>Purchase credits</h2><p>PayPal handles payment. You will return here to confirm and receive your credits.</p>
<button class="buy" data-pack="starter" disabled>200 credits — $5</button><button class="buy" data-pack="value" disabled>500 credits — $10</button>
<button id="resume" hidden>Resume pending checkout</button><button id="confirm" hidden>Confirm pending purchase</button><small>Prices are in USD. These are prepaid FreshFact service credits, not money or cryptocurrency. Keep your PayPal transaction receipt. <a href="https://github.com/jeffjwebb-png/Fresh-Fact/issues">Report a purchase problem</a> without posting your key or private payment details.</small></section>
<section><h2>Use your credits</h2><label for="source">Public page URL</label><input id="source" type="url" placeholder="https://example.com/article"><button id="retrieve" disabled>Get Evidence Receipt — 1 credit</button>
<button id="download" disabled>Download receipt</button><details><summary>Receipt JSON</summary><pre id="result"></pre></details>
<p>For an AI agent: send your key in the X-FreshFact-Key header and a unique Idempotency-Key with the request. Reuse the same request ID to retry the same input without a second charge. Keep keys out of URLs.</p></section>
<p><a href="/checkout/usdc">Pay per request with USDC on Base</a></p>
<script nonce="${nonce}">
(() => {
  'use strict';
  const available=${Boolean(available)};
  const storageName='freshfact-credit-key-${mode}';
  const pendingName=storageName+'-purchase';
  const useName=storageName+'-request';
  const $=id=>document.getElementById(id);
  let key='',receipt='';
  const validKey=value=>/^ffk_[a-f0-9]{64}$/.test(value||'');
  function status(message){$('status').textContent=message;}
  function pending(){return JSON.parse(localStorage.getItem(pendingName)||'null');}
  function controls(){
    const hasKey=validKey(key)&&available;
    $('backup').disabled=!hasKey; $('create').disabled=!available||hasKey;
    $('retrieve').disabled=!hasKey;
    const waiting=pending();
    document.querySelectorAll('.buy').forEach(button=>button.disabled=!hasKey||!$('saved').checked||Boolean(waiting));
    $('confirm').hidden=!waiting?.orderId;
    $('resume').hidden=!waiting;
  }
  async function api(path,{method='GET',body,id}={}){
    const response=await fetch(path,{method,cache:'no-store',headers:{'X-FreshFact-Key':key,
      ...(body?{'Content-Type':'application/json'}:{}),...(id?{'Idempotency-Key':id}:{})},...(body?{body:JSON.stringify(body)}:{})});
    const result=await response.json();
    if(!response.ok){const error=new Error(result.message||'Request failed. Retry the same operation.');error.status=response.status;throw error;}
    return {result,response};
  }
  async function refresh(){const {result}=await api('/api/credits/balance');$('balance').textContent=String(result.balance);controls();}
  async function recoverPurchase(){
    if(pending())return;
    const {result}=await api('/api/credits/orders');const order=result.orders.find(x=>!x.credited_at);
    if(order)localStorage.setItem(pendingName,JSON.stringify({id:order.checkout_id,orderId:order.order_id,pack:order.pack}));
    controls();
  }
  async function confirm(){
    const order=pending(); if(!order?.orderId)throw new Error('No pending order.');
    status('Confirming your PayPal purchase. Do not start another payment.');
    const {result}=await api('/api/credits/capture',{method:'POST',body:{orderId:order.orderId}});
    localStorage.removeItem(pendingName);history.replaceState(null,'','/credits');
    $('balance').textContent=String(result.balance);controls();
    status('Purchase confirmed. '+result.credits+' credits added; current balance '+result.balance+'.');
  }
  function action(id,fn){$(id).addEventListener('click',async()=>{const button=$(id);button.disabled=true;try{await fn();}catch(error){status(error.message);}finally{button.disabled=false;controls();}});}
  action('create',async()=>{
    const bytes=crypto.getRandomValues(new Uint8Array(32));
    key='ffk_'+Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
    localStorage.setItem(storageName,key);
    await api('/api/credits/account',{method:'POST',body:{}});await refresh();status('Key created. Download and save a private backup before paying.');
  });
  function download(text,name,type){const url=URL.createObjectURL(new Blob([text],{type}));const link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  action('backup',async()=>{download(key+'\\n','freshfact-credit-key.txt','text/plain');status('Keep the downloaded key private. Use it to restore your balance.');});
  action('restore-button',async()=>{
    if(pending())throw new Error('Confirm the pending purchase before switching credit keys.');
    const restored=$('restore').value.trim();if(!validKey(restored))throw new Error('Enter your complete FreshFact credit key.');
    const previous=key;key=restored;
    try{await refresh();}catch(error){key=previous;throw error;}
    localStorage.setItem(storageName,key);$('restore').value='';$('saved').checked=false;await recoverPurchase();controls();status('Existing balance restored.');
  });
  $('saved').addEventListener('change',controls);
  async function purchase(pack){
    document.querySelectorAll('.buy').forEach(b=>b.disabled=true);
    try{
      let order=pending();
      if(order && order.pack!==pack)throw new Error('Finish the pending purchase first.');
      order=order||{id:crypto.randomUUID(),pack};localStorage.setItem(pendingName,JSON.stringify(order));
      const {result}=await api('/api/credits/orders',{method:'POST',body:{pack:order.pack},id:order.id});
      order.orderId=result.orderId;localStorage.setItem(pendingName,JSON.stringify(order));
      if(result.credited)return await confirm();
      location.assign(result.approvalUrl);
    }catch(error){status(error.message+' Keep this page to recover the same purchase.');}finally{controls();}
  }
  document.querySelectorAll('.buy').forEach(button=>button.addEventListener('click',()=>purchase(button.dataset.pack)));
  action('resume',()=>purchase(pending().pack));
  action('confirm',confirm);
  action('retrieve',async()=>{
    const source=$('source').value.trim();const parsed=new URL(source);
    if(!['http:','https:'].includes(parsed.protocol))throw new Error('Use a public HTTP or HTTPS URL.');
    const endpoint='/api/evidence?'+new URLSearchParams({url:parsed.href});
    let operation=JSON.parse(localStorage.getItem(useName)||'null');
    if(operation && operation.endpoint!==endpoint)throw new Error('Retry the previous URL before starting a different request.');
    operation=operation||{endpoint,id:crypto.randomUUID()};localStorage.setItem(useName,JSON.stringify(operation));
    let delivered;
    try{delivered=await api(operation.endpoint,{id:operation.id});}
    catch(error){if([400,401,402,405,413,415,422].includes(error.status))localStorage.removeItem(useName);throw error;}
    const {result,response}=delivered;
    receipt=JSON.stringify(result,null,2);$('result').textContent=receipt;$('download').disabled=false;
    localStorage.removeItem(useName);$('balance').textContent=response.headers.get('X-FreshFact-Credits-Remaining');
    status('Evidence Receipt delivered. This request costs 1 credit; retries with the same request ID are not charged again.');
  });
  action('download',async()=>{if(receipt)download(receipt,'freshfact-evidence-receipt.json','application/json');});
  (async()=>{try{
    key=localStorage.getItem(storageName)||'';
    const parameters=new URLSearchParams(location.search);
    if(parameters.get('paypal')==='cancel'){history.replaceState(null,'','/credits');status('PayPal checkout cancelled. Your pending order is saved; resume or confirm the same purchase.');}
    controls();if(!available||!validKey(key))return;
    await api('/api/credits/account',{method:'POST',body:{}});await refresh();await recoverPurchase();
    const previousUse=JSON.parse(localStorage.getItem(useName)||'null');
    if(previousUse)$('source').value=new URL(previousUse.endpoint,location.origin).searchParams.get('url');
    if(parameters.get('paypal')==='return'){
      const order=pending();if(!order?.orderId||order.orderId!==parameters.get('token'))throw new Error('Return order does not match the saved purchase. Use the original browser and credit key.');
      await confirm();
    }else if(pending())status('A purchase is pending. Confirm it before starting another payment.');
  }catch(error){status(error.message);}})();
})();
</script></body></html>`;
}
function sendCreditPage(res,{available,mode}) {
  const nonce=crypto.randomBytes(18).toString('base64');
  res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
    'Content-Security-Policy':`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`});
  return res.type('html').send(buildCreditPage({available,mode,nonce}));
}
module.exports={buildCreditPage,sendCreditPage};
