const test=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {PGlite}=require('@electric-sql/pglite');
const {CreditStore}=require('./creditStore');
const {PayPalCredits,PACKS,validateCapture,approvalUrl}=require('./paypalCredits');
const {createCredits}=require('./creditRoutes');
const {createPreflightGate,PreflightError}=require('./preflightGate');
const {buildCreditPage}=require('./creditPage');
const {mkdtemp,rm}=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const key='ffk_'+'a'.repeat(64), other='ffk_'+'b'.repeat(64);
const checkoutId='checkout-1234567890';
const orderId='ORDER123456789';
const captureId='CAPTURE123456789';

// PGlite runs the PostgreSQL engine. Serialize each connection transaction as
// a real pool does for a single connection; production also uses row locks.
function poolFor(db){
  let queue=Promise.resolve();
  async function acquire(){let release;const wait=queue;queue=new Promise(resolve=>release=resolve);await wait;return release;}
  async function query(sql,values){
    if(!values && sql.includes('CREATE TABLE')){const results=await db.exec(sql);return results.at(-1);}
    return db.query(sql,values);
  }
  return {async query(sql,values){const release=await acquire();try{return await query(sql,values);}finally{release();}},
    async connect(){const release=await acquire();return {query,release};}};
}
async function fixture(t,location){const db=new PGlite(location);t.after(()=>db.close());const store=new CreditStore(poolFor(db),'live');await store.init();return {db,store};}
async function fund(store,k=key,id=checkoutId,order=orderId,capture=captureId,pack=PACKS.starter){await store.account(k);await store.createCheckout(k,id,pack);await store.saveOrder(id,order,'https://www.paypal.com/checkoutnow?token='+order);return store.credit(k,order,capture);}

test('PostgreSQL ledger credits a purchase once, deducts once under retries, and never overspends',async t=>{
  const {store}=await fixture(t);
  assert.equal((await fund(store)).balance,200);
  const additions=await Promise.all(Array.from({length:5},()=>store.credit(key,orderId,captureId)));
  assert.ok(additions.every(x=>x.balance===200&&x.repeated));
  const result={data:{text:'Complete delivered source'},receipt:{receiptId:'sample'}};
  const uses=await Promise.all(Array.from({length:8},()=>store.spend(key,'request-1234567890','input',1,result)));
  assert.equal(uses.filter(x=>!x.repeated).length,1);
  assert.equal(await store.balance(key),199);
  assert.deepEqual((await store.previous(key,'request-1234567890','input')).result,result);
  await assert.rejects(store.spend(key,'request-1234567890','different',1,result),{code:'REQUEST_ID_REUSED'});
  await assert.rejects(store.spend(key,'request-overspend-1234','input',200,result),{code:'INSUFFICIENT_CREDITS'});
  assert.equal(await store.balance(key),199);
  const tooMany=await Promise.allSettled(Array.from({length:205},(_,i)=>store.spend(key,'unique-request-'+String(i).padStart(6,'0'),'input',1,result)));
  assert.equal(tooMany.filter(x=>x.status==='fulfilled').length,199);
  assert.equal(await store.balance(key),0);
});

test('credit ownership, environment isolation, unique captures and rollback are enforced',async t=>{
  const {db,store}=await fixture(t);await fund(store);await store.account(other);
  await assert.rejects(store.order(other,orderId),{code:'UNKNOWN_ORDER'});
  await assert.rejects(store.createCheckout(other,checkoutId,PACKS.starter),{code:'REQUEST_ID_REUSED'});
  await store.createCheckout(other,'other-checkout-12345',PACKS.value);await store.saveOrder('other-checkout-12345','OTHERORDER12345','https://www.paypal.com/');
  await assert.rejects(store.credit(other,'OTHERORDER12345',captureId));
  assert.equal(await store.balance(other),0);
  assert.equal((await store.order(other,'OTHERORDER12345')).credited_at,null);
  const sandbox=new CreditStore(poolFor(db),'sandbox');
  await assert.rejects(sandbox.balance(key),{code:'UNKNOWN_CREDIT_KEY'});
  const stored=await db.query('SELECT key_hash FROM ff_credit_accounts');
  assert.ok(stored.rows.every(row=>row.key_hash!==key && !row.key_hash.startsWith('ffk_')));
});

test('customer balance and replayed result survive closing and reopening persistent PostgreSQL storage',async()=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),'freshfact-credits-'));
  let db;
  try{
    db=new PGlite(directory);let store=new CreditStore(poolFor(db),'live');await store.init();await fund(store);
    await store.spend(key,'persist-request-12345','input',2,{answer:'saved result'});
    await db.close();db=new PGlite(directory);store=new CreditStore(poolFor(db),'live');await store.init();
    assert.equal(await store.balance(key),198);
    assert.deepEqual((await store.previous(key,'persist-request-12345','input')).result,{answer:'saved result'});
  }finally{if(db)await db.close();await rm(directory,{recursive:true,force:true});}
});

function paidOrder(overrides={}){return {id:orderId,status:'COMPLETED',purchase_units:[{custom_id:checkoutId,payments:{captures:[{id:captureId,status:'COMPLETED',amount:{currency_code:'USD',value:'5.00'}}]}}],...overrides};}
test('PayPal capture accepts only the completed expected order and exact currency, amount and purchase identity',()=>{
  const expected={order_id:orderId,checkout_id:checkoutId,cents:500};
  assert.equal(validateCapture(paidOrder(),expected),captureId);
  for(const altered of [paidOrder({id:'OTHER'}),paidOrder({status:'APPROVED'}),paidOrder({purchase_units:[]}),
    paidOrder({purchase_units:[{custom_id:checkoutId,payments:{captures:[{id:captureId,status:'PENDING',amount:{currency_code:'USD',value:'5.00'}}]}}]}),
    paidOrder({purchase_units:[{custom_id:checkoutId,payments:{captures:[{id:captureId,status:'COMPLETED',amount:{currency_code:'EUR',value:'5.00'}}]}}]})])assert.throws(()=>validateCapture(altered,expected),{code:'PAYMENT_NOT_CONFIRMED'});
  assert.throws(()=>validateCapture(paidOrder(),{...expected,cents:1000}));
  assert.throws(()=>validateCapture(paidOrder(),{...expected,checkout_id:'another'}));
  assert.throws(()=>approvalUrl({links:[{rel:'approve',href:'https://www.paypal.com.attacker.example/'}]},'live'));
});

test('PayPal recovers a completed capture without issuing another capture; secrets and error payloads stay private',async()=>{
  const calls=[];
  const paypal=new PayPalCredits({clientId:'client',secret:'private-secret',mode:'live',baseUrl:'https://fresh-fact.onrender.com',fetchImpl:async(url,options)=>{
    calls.push({url,options});return {ok:true,json:async()=>url.endsWith('/token')?{access_token:'token',expires_in:3600}:paidOrder()};
  }});
  assert.equal(await paypal.capture({order_id:orderId,checkout_id:checkoutId,cents:500}),captureId);
  assert.equal(calls.filter(x=>x.url.endsWith('/capture')).length,0);
  assert.ok(calls.every(x=>x.url.startsWith('https://api-m.paypal.com/')));
  assert.equal(paypal.requestId('capture',checkoutId),paypal.requestId('capture',checkoutId));
  assert.notEqual(paypal.requestId('capture',checkoutId),paypal.requestId('create',checkoutId));
  paypal.token=null;paypal.fetch=async()=>({ok:false,json:async()=>({error:'private-secret'})});
  await assert.rejects(paypal.accessToken(),error=>!error.message.includes('private-secret')&&error.code==='PAYPAL_UNAVAILABLE');
});

test('HTTP purchase to successful delivery to retry works; failed sources, empty POSTs and wrong owners never deduct',async t=>{
  const {store}=await fixture(t);const app=express();app.use(express.json());
  const mockPayPal={mode:'live',create:async()=>({id:orderId,links:[{rel:'payer-action',href:'https://www.paypal.com/checkoutnow?token='+orderId}]}),capture:async()=>captureId};
  const credits=await createCredits({store,paypal:mockPayPal});credits.mount(app);app.use(credits.authenticate);
  let preparations=0;
  app.use(createPreflightGate({paidPaths:new Set(['/api/evidence','/api/verify']),prepare:async req=>{
    preparations++;if(req.query.url==='bad')throw new PreflightError(422,'EMPTY_SOURCE','No usable source.');
    if(req.method==='POST'&&!req.body?.claim)throw new PreflightError(400,'INVALID_INPUT','Provide claim.');
    return {data:{text:'Delivered data'},receipt:{receiptId:'test'}};
  }}));
  app.use(credits.deliver);app.use((req,res)=>res.status(402).json({error:'USDC_REQUIRED'}));
  const server=app.listen(0,'127.0.0.1');t.after(()=>server.close());await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  async function request(route,{method='GET',body,k=key,id,...headers}={}){return fetch(base+route,{method,headers:{'X-FreshFact-Key':k,...(body?{'Content-Type':'application/json'}:{}),...(id?{'Idempotency-Key':id}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})});}
  assert.equal((await request('/api/credits/account',{method:'POST',body:{}})).status,200);
  const order=await request('/api/credits/orders',{method:'POST',id:checkoutId,body:{pack:'starter'}});assert.equal(order.status,200);
  assert.equal((await request('/api/credits/capture',{method:'POST',k:other,body:{orderId}})).status,404);
  let response=await request('/api/credits/capture',{method:'POST',body:{orderId}});assert.equal((await response.json()).balance,200);
  response=await request('/api/credits/capture',{method:'POST',body:{orderId}});assert.equal((await response.json()).balance,200);
  response=await request('/api/evidence?url=good',{id:'http-request-123456'});assert.equal(response.status,200);assert.equal(response.headers.get('X-FreshFact-Credits-Remaining'),'199');
  const delivered=await response.json();const prepared=preparations;
  response=await request('/api/evidence?url=good',{id:'http-request-123456'});assert.deepEqual(await response.json(),delivered);assert.equal(preparations,prepared);assert.equal(response.headers.get('X-FreshFact-Replayed'),'true');
  assert.equal((await request('/api/evidence?url=bad',{id:'failed-request-12345'})).status,422);
  assert.equal((await request('/api/verify',{method:'POST',body:{},id:'empty-post-123456789'})).status,400);
  assert.equal((await request('/api/evidence?url=good',{id:'mixed-request-123456','PAYMENT-SIGNATURE':'present'})).status,400);
  assert.equal((await request('/api/evidence?url=good')).status,400);
  assert.equal(await store.balance(key),199);
  assert.equal((await request('/api/credits/orders',{method:'POST',id:'bad-pack-1234567890',body:{pack:'constructor'}})).status,400);
  assert.equal((await request('/api/credits/orders',{method:'POST',id:'bad-origin-123456789',body:{pack:'starter'},Origin:'https://attacker.example'})).status,403);
});

test('checkout is disabled without durable storage; browser script compiles and requires backup acknowledgement',async()=>{
  const credits=await createCredits({env:{PAYPAL_MODE:'live',PAYPAL_CLIENT_ID:'id',PAYPAL_CLIENT_SECRET:'secret',FRESHFACT_CREDITS_ENABLED:'true'}});
  assert.equal(credits.available,false);
  const html=buildCreditPage({available:true,mode:'live',nonce:'safenonce'});
  const script=html.match(/<script[^>]*>([\s\S]*)<\/script>/)[1];new vm.Script(script);
  assert.ok(html.includes('I have saved a private copy'));
  assert.ok(html.includes('Restore an existing credit key'));
  assert.ok(!html.includes('secret'));
});
