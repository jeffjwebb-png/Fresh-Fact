const { Pool } = require('pg');
const { CreditStore, CreditError, keyHash, validRequestId } = require('./creditStore');
const { PayPalCredits, PACKS, approvalUrl } = require('./paypalCredits');
const { requestKey } = require('./preflightGate');
const { sendDelivery } = require('./deliveryJson');
const { sendCreditPage } = require('./creditPage');
const COSTS = Object.freeze({ '/api/evidence':1, '/api/verify':2, '/api/research':2 });

function creditKey(req) {
  const header=req.get('X-FreshFact-Key');
  const auth=req.get('Authorization');
  return header || (auth?.startsWith('Bearer ffk_') ? auth.slice(7) : null);
}
function replyError(res,error) {
  const known=error instanceof CreditError;
  if (!known) console.error(JSON.stringify({type:'credit_error',code:'INTERNAL_ERROR'}));
  return res.status(known?error.status:503).json({error:known?error.code:'CREDITS_UNAVAILABLE',
    message:known?error.message:'Credits are temporarily unavailable. Retry with the same request ID; do not pay again.'});
}
function event(type, fields={}) { console.log(JSON.stringify({type,...fields,at:new Date().toISOString()})); }
function rateLimit(max=40) {
  const entries=new Map();
  return (req,res,next)=>{
    const now=Date.now();
    for(const [key,value] of entries) if(value.until<now) entries.delete(key);
    const key=req.ip;
    const entry=entries.get(key)||{count:0,until:now+60000};
    if(entries.size>10000 && !entries.has(key)) return res.status(503).json({error:'BUSY'});
    entries.set(key,entry); entry.count++;
    if(entry.count>max) { res.set('Retry-After','60'); return res.status(429).json({error:'RATE_LIMITED',message:'Retry shortly.'}); }
    next();
  };
}
async function createCredits({ env=process.env, baseUrl='https://fresh-fact.onrender.com', store, paypal, purchasesEnabled=true, verifyPayPal=false }={}) {
  let available=false;
  const mode=env.PAYPAL_MODE;
  const secret=env.PAYPAL_CLIENT_SECRET || env['PAYPAY-CLIENT_SECRET'];
  if(store && paypal) available=true;
  else if(env.FRESHFACT_CREDITS_ENABLED==='true' && env.DATABASE_URL && env.PAYPAL_CLIENT_ID && secret && ['live','sandbox'].includes(mode)) {
    const pool=new Pool({connectionString:env.DATABASE_URL,max:5,connectionTimeoutMillis:5000,idleTimeoutMillis:30000});
    pool.on('error',()=>event('credit_database_error'));
    store=new CreditStore(pool,mode);
    try { await store.init(); paypal=new PayPalCredits({clientId:env.PAYPAL_CLIENT_ID,secret,mode,baseUrl}); available=true; }
    catch { await pool.end().catch(()=>{}); event('credit_database_unavailable'); }
  }
  // This OAuth check does not create an order or move money. It can verify
  // operator credentials while checkout remains disabled for missing storage.
  let paypalStatus='unconfigured';
  if(!paypal && env.PAYPAL_CLIENT_ID && secret && ['live','sandbox'].includes(mode)) paypal=new PayPalCredits({clientId:env.PAYPAL_CLIENT_ID,secret,mode,baseUrl});
  if(paypal) {
    paypalStatus='unverified';
    if(verifyPayPal) {
      try{await paypal.accessToken();paypalStatus='authenticated';}
      catch{paypalStatus='authentication_failed';available=false;event('credit_paypal_authentication_failed');}
    }
  }
  const runtime={available,paypalStatus,mode:paypal?.mode||(['live','sandbox'].includes(mode)?mode:'unconfigured')};
  function requireReady() { if(!available) throw new CreditError(503,'CREDITS_UNAVAILABLE','Credit purchases are not enabled yet. No payment has been started.'); }
  function mount(app) {
    app.get('/credits',(req,res)=>{event('credit_checkout_view',{available}); return sendCreditPage(res,{available,mode:runtime.mode});});
    app.use('/api/credits',(req,res,next)=>{
      res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex, nofollow'});
      const origin=req.get('Origin');
      if(origin && origin!==baseUrl) return res.status(403).json({error:'ORIGIN_NOT_ALLOWED'});
      next();
    },rateLimit());
    const route=(fn)=>async(req,res)=>{try{requireReady();await fn(req,res);}catch(error){replyError(res,error);}};
    app.get('/api/credits/config',(req,res)=>res.json({available,mode:runtime.mode,packs:Object.values(PACKS),costs:COSTS}));
    app.post('/api/credits/account',route(async(req,res)=>{
      const balance=await store.account(creditKey(req)); res.json({balance});
    }));
    app.get('/api/credits/balance',route(async(req,res)=>{
      res.json({balance:await store.balance(creditKey(req))});
    }));
    app.get('/api/credits/orders',route(async(req,res)=>{
      res.json({orders:await store.orders(creditKey(req))});
    }));
    app.post('/api/credits/orders',route(async(req,res)=>{
      if(!purchasesEnabled) throw new CreditError(503,'PRODUCT_PAUSED','Credit purchases are paused while Evidence is unavailable.');
      const key=creditKey(req); keyHash(key);
      const pack=Object.hasOwn(PACKS,req.body?.pack)?PACKS[req.body.pack]:null;
      if(!pack) throw new CreditError(400,'INVALID_PACK','Choose starter (200 credits for $5) or value (500 credits for $10).');
      const id=validRequestId(req.get('Idempotency-Key'));
      const order=await store.createCheckout(key,id,pack);
      if(order.credited_at) return res.json({orderId:order.order_id,credited:true});
      if(order.order_id) return res.json({orderId:order.order_id,approvalUrl:order.approval_url});
      if(Date.now()-new Date(order.created_at).getTime()>5*60*60*1000) throw new CreditError(409,'CHECKOUT_EXPIRED','This checkout could not be recovered automatically. Contact FreshFact before starting another payment.');
      event('credit_order_started',{pack:pack.id,checkoutId:id});
      const result=await paypal.create(order);
      if(!/^[A-Z0-9]{5,64}$/.test(result.id||'')) throw new Error('INVALID_ORDER');
      const url=approvalUrl(result,paypal.mode);
      await store.saveOrder(id,result.id,url);
      event('credit_order_created',{pack:pack.id,orderId:result.id});
      res.json({orderId:result.id,approvalUrl:url});
    }));
    app.post('/api/credits/capture',route(async(req,res)=>{
      const key=creditKey(req);
      if(!/^[A-Z0-9]{5,64}$/.test(req.body?.orderId||'')) throw new CreditError(400,'INVALID_ORDER','Provide the PayPal order ID.');
      const order=await store.order(key,req.body.orderId);
      if(order.credited_at) return res.json({balance:await store.balance(key),credits:order.credits,repeated:true});
      const capture=await paypal.capture(order);
      const credited=await store.credit(key,order.order_id,capture);
      event('credit_purchase_confirmed',{orderId:order.order_id,credits:credited.credits,repeated:credited.repeated});
      res.json(credited);
    }));
  }
  const authenticate=async(req,res,next)=>{
    const key=creditKey(req); if(!key || !COSTS[req.path]) return next();
    try {
      requireReady(); keyHash(key);
      const method=req.path==='/api/evidence'?'GET':'POST';
      if(req.method!==method) throw new CreditError(405,'METHOD_NOT_ALLOWED','Use '+method+' for this endpoint.');
      if(req.get('PAYMENT-SIGNATURE') || req.get('X-PAYMENT')) throw new CreditError(400,'MULTIPLE_PAYMENT_METHODS','Choose credits or USDC for this request, not both.');
      const id=validRequestId(req.get('Idempotency-Key'));
      const inputHash=requestKey(req);
      // Replay before source retrieval: a completed retry also works when the source goes offline.
      const previous=await store.previous(key,id,inputHash);
      if(previous) {
        req.creditPayment=true;
        res.set({'X-FreshFact-Credits-Remaining':String(await store.balance(key)),'X-FreshFact-Credits-Cost':String(previous.cost),'X-FreshFact-Replayed':'true'});
        return sendDelivery(res,previous.result);
      }
      if(await store.balance(key)<COSTS[req.path]) throw new CreditError(402,'INSUFFICIENT_CREDITS','Buy more credits at /credits. No credits were deducted.');
      req.creditContext={key,id,inputHash}; next();
    }catch(error){replyError(res,error);}
  };
  const deliver=async(req,res,next)=>{
    if(!req.creditContext) return next();
    try {
      if(!req.preparedResponse) throw new CreditError(400,'INVALID_INPUT','Provide the required input. No credits were deducted.');
      const {key,id,inputHash}=req.creditContext;
      const paid=await store.spend(key,id,inputHash,COSTS[req.path],req.preparedResponse);
      req.creditPayment=true;
      res.set({'X-FreshFact-Credits-Remaining':String(paid.balance),'X-FreshFact-Credits-Cost':String(paid.cost),'X-FreshFact-Replayed':String(paid.repeated)});
      event('credit_delivery',{path:req.path,cost:paid.cost,repeated:paid.repeated});
      return sendDelivery(res,paid.result);
    }catch(error){replyError(res,error);}
  };
  return {...runtime,mount,authenticate,deliver};
}
module.exports={createCredits,creditKey,COSTS};
