"use strict";
// Redis-compatible client with eval(script, {keys, arguments}).
// Separate sandbox and live namespaces. Account IDs must come from authentication.
const PACKS = Object.freeze({ small: Object.freeze({ cents: 500, credits: 200 }), large: Object.freeze({ cents: 1000, credits: 500 }) });
const depositScript = `
if redis.call('EXISTS', KEYS[2]) == 1 then
 return {0, redis.call('GET', KEYS[1]) or '0'}
end
local balance = redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('SET', KEYS[2], ARGV[2])
redis.call('LPUSH', KEYS[3], ARGV[3])
return {1, balance}
`;
const debitScript = `
if redis.call('EXISTS', KEYS[2]) == 1 then return {-1, redis.call('GET', KEYS[1]) or '0'} end
local balance = tonumber(redis.call('GET', KEYS[1]) or '0')
if balance < 1 then return {0, balance} end
balance = redis.call('DECR', KEYS[1])
redis.call('SET', KEYS[2], '1')
redis.call('LPUSH', KEYS[3], ARGV[1])
return {1, balance}
`;
function createLedger(redis, mode) {
 if (!['sandbox','live'].includes(mode)) throw Error('Invalid credit mode');
 const prefix = 'freshfact:credits:v1:' + mode + ':';
 function safe(id) { if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw Error('Invalid identifier'); return id; }
 const account = id => prefix + 'account:' + safe(id);
 return {
  async balance(id) { return Number(await redis.get(account(id)+':balance') || 0); },
  async history(id) { return (await redis.lRange(account(id)+':history',0,99)).map(JSON.parse); },
  // Invoke only after server-side verification of a completed PayPal capture,
  // including merchant, currency, amount and authenticated order ownership.
  async deposit(id, captureId, pack) {
   if (!Object.hasOwn(PACKS,pack)) throw Error('Invalid pack');
   const a=account(id), p=PACKS[pack];
   const result=await redis.eval(depositScript,{keys:[a+':balance',prefix+'capture:'+safe(captureId),a+':history'],arguments:[String(p.credits),safe(id),JSON.stringify({type:'purchase',credits:p.credits,captureId,at:new Date().toISOString()})]});
   return {applied:Number(result[0])===1,balance:Number(result[1])};
  },
  // Invoke only after successful preparation, before delivering the result.
  async debit(id, requestId) {
   const a=account(id);
   const result=await redis.eval(debitScript,{keys:[a+':balance',a+':request:'+safe(requestId),a+':history'],arguments:[JSON.stringify({type:'usage',credits:-1,requestId,at:new Date().toISOString()})]});
   return {status:Number(result[0]),balance:Number(result[1])};
  }
 };
}
module.exports={PACKS,createLedger};
