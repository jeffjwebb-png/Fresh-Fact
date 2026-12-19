"use strict";
const {PACKS}=require('./creditLedger');
function createPayPal({clientId,clientSecret,mode,merchantId}) {
 if (!['sandbox','live'].includes(mode)||!clientId||!clientSecret||!merchantId) throw Error('Missing PayPal configuration');
 const base=mode==='live'?'https://api-m.paypal.com':'https://api-m.sandbox.paypal.com';
 async function request(path,method='GET',body,id) {
  const auth=await fetch(base+'/v1/oauth2/token',{method:'POST',headers:{Authorization:'Basic '+Buffer.from(clientId+':'+clientSecret).toString('base64'),'Content-Type':'application/x-www-form-urlencoded'},body:'grant_type=client_credentials',signal:AbortSignal.timeout(15000)});
  if(!auth.ok) throw Error('PayPal authentication failed');
  const {access_token}=await auth.json();
  const response=await fetch(base+path,{method,headers:{Authorization:'Bearer '+access_token,'Content-Type':'application/json',...(id?{'PayPal-Request-Id':id}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000)});
  if(!response.ok) throw Error('PayPal request failed: '+response.status);
  return response.json();
 }
 function amount(pack){if(!Object.hasOwn(PACKS,pack))throw Error('Unknown pack');return (PACKS[pack].cents/100).toFixed(2);}
 function validateId(id){if(typeof id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw Error('Invalid ID');return id;}
 return {
  async createOrder(account,pack,requestId){
   return request('/v2/checkout/orders','POST',{intent:'CAPTURE',purchase_units:[{custom_id:validateId(account)+':'+pack,amount:{currency_code:'USD',value:amount(pack)}}]},validateId(requestId));
  },
  async captureOrder(orderId,account,pack,requestId){
   const path='/v2/checkout/orders/'+validateId(orderId);
   const expected=amount(pack);
   const check=o=>{const u=o.purchase_units?.[0];if(o.id!==orderId||o.purchase_units?.length!==1||u.custom_id!==validateId(account)+':'+pack||u.payee?.merchant_id!==merchantId||u.amount?.currency_code!=='USD'||u.amount?.value!==expected)throw Error('Order ownership or amount mismatch');return u;};
   let order=await request(path);check(order);
   if(order.status!=='COMPLETED'){if(order.status!=='APPROVED')throw Error('Order not approved');await request(path+'/capture','POST',{},validateId(requestId));order=await request(path);}
   const unit=check(order), captures=unit.payments?.captures;
   if(order.status!=='COMPLETED'||captures?.length!==1||captures[0].status!=='COMPLETED'||captures[0].amount?.currency_code!=='USD'||captures[0].amount?.value!==expected)throw Error('Payment not fully captured');
   return {captureId:validateId(captures[0].id),pack};
  }
 };
}
module.exports={createPayPal};
