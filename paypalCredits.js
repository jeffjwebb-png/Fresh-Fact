const crypto = require('node:crypto');
const { CreditError } = require('./creditStore');
const PACKS = Object.freeze({
  starter: Object.freeze({ id: 'starter', cents: 500, credits: 200 }),
  value: Object.freeze({ id: 'value', cents: 1000, credits: 500 }),
});

class PayPalCredits {
  constructor({ clientId, secret, mode, baseUrl, fetchImpl = fetch }) {
    if (!['live','sandbox'].includes(mode)) throw new Error('INVALID_PAYPAL_MODE');
    this.clientId=clientId; this.secret=secret; this.mode=mode; this.baseUrl=baseUrl;
    this.api=mode==='live'?'https://api-m.paypal.com':'https://api-m.sandbox.paypal.com';
    this.fetch=fetchImpl; this.token=null; this.tokenUntil=0;
  }
  async accessToken() {
    if (this.token && Date.now()<this.tokenUntil) return this.token;
    const response=await this.fetch(this.api+'/v1/oauth2/token',{
      method:'POST', signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Basic '+Buffer.from(this.clientId+':'+this.secret).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},
      body:'grant_type=client_credentials',
    });
    const body=await response.json();
    if (!response.ok || typeof body.access_token!=='string') throw new CreditError(503,'PAYPAL_UNAVAILABLE','PayPal authentication is unavailable. No payment was started.');
    this.token=body.access_token; this.tokenUntil=Date.now()+Math.max(0,(Number(body.expires_in)||0)-60)*1000;
    return this.token;
  }
  async request(path, method='GET', body, requestId) {
    const token=await this.accessToken();
    const response=await this.fetch(this.api+path,{method,signal:AbortSignal.timeout(20000),headers:{
      Authorization:'Bearer '+token,'Content-Type':'application/json',Prefer:'return=representation',
      ...(requestId?{'PayPal-Request-Id':requestId}:{}),
    },...(body===undefined?{}:{body:JSON.stringify(body)})});
    const result=await response.json();
    if (!response.ok) {
      if (response.status===401) { this.token=null; this.tokenUntil=0; }
      // Never echo provider payloads, authorization headers or credentials.
      throw new CreditError(502,'PAYPAL_REQUEST_FAILED','PayPal could not confirm this operation. Retry the same purchase; do not create another payment.');
    }
    return result;
  }
  requestId(operation, id) { return crypto.createHash('sha256').update(this.mode+':'+operation+':'+id).digest('hex').slice(0,38); }
  async create(order) {
    return this.request('/v2/checkout/orders','POST',{
      intent:'CAPTURE', purchase_units:[{reference_id:order.checkout_id,custom_id:order.checkout_id,
        description:`FreshFact: ${order.credits} prepaid API credits`,amount:{currency_code:'USD',value:(order.cents/100).toFixed(2)}}],
      payment_source:{paypal:{experience_context:{brand_name:'FreshFact',shipping_preference:'NO_SHIPPING',user_action:'PAY_NOW',
        return_url:this.baseUrl+'/credits?paypal=return',cancel_url:this.baseUrl+'/credits?paypal=cancel'}}},
    },this.requestId('create',order.checkout_id));
  }
  async capture(order) {
    // GET first recovers a previous capture whose response or DB commit was lost.
    let result=await this.request('/v2/checkout/orders/'+encodeURIComponent(order.order_id));
    if (result.status!=='COMPLETED') result=await this.request('/v2/checkout/orders/'+encodeURIComponent(order.order_id)+'/capture','POST',{},this.requestId('capture',order.checkout_id));
    return validateCapture(result,order);
  }
}
function validateCapture(result,order) {
  const units=result?.purchase_units;
  const captures=units?.[0]?.payments?.captures;
  const capture=captures?.[0];
  if(result?.id!==order.order_id || result.status!=='COMPLETED' || units?.length!==1 || captures?.length!==1 ||
    units[0].custom_id!==order.checkout_id || capture.status!=='COMPLETED' || !/^[A-Z0-9]{5,64}$/.test(capture.id||'') ||
    capture.amount?.currency_code!=='USD' || capture.amount.value!==(order.cents/100).toFixed(2)) {
    throw new CreditError(409,'PAYMENT_NOT_CONFIRMED','Payment is not confirmed for this credit pack. No credits have been added. Retry confirmation for this same order.');
  }
  return capture.id;
}
function approvalUrl(result,mode) {
  const link=result.links?.find(x=>['payer-action','approve'].includes(x.rel))?.href;
  let url; try { url=new URL(link); } catch { throw new Error('INVALID_PAYPAL_APPROVAL'); }
  const allowed=mode==='live'?['www.paypal.com','paypal.com']:['www.sandbox.paypal.com','sandbox.paypal.com'];
  if(url.protocol!=='https:' || !allowed.includes(url.hostname) || url.username || url.password) throw new Error('INVALID_PAYPAL_APPROVAL');
  return url.href;
}
module.exports={PayPalCredits,PACKS,validateCapture,approvalUrl};
