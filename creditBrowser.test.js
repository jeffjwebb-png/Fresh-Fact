const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const {buildCreditPage}=require('./creditPage');

function browser(storage,fetchImpl,search=''){
  const html=buildCreditPage({available:true,mode:'live',nonce:'test-nonce'});
  const nodes=new Map();
  function node(id){if(!nodes.has(id))nodes.set(id,{id,value:'',checked:false,hidden:false,disabled:false,textContent:'',events:{},addEventListener(event,fn){this.events[event]=fn;},click(){}});return nodes.get(id);}
  for(const match of html.matchAll(/id="([^"]+)"/g))node(match[1]);
  const buttons=['starter','value'].map(pack=>({...node('buy-'+pack),dataset:{pack}}));
  let navigated='';
  const context={document:{getElementById:node,querySelectorAll:()=>buttons,createElement:()=>({click(){}})},
    localStorage:{getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    location:{search,origin:'https://fresh-fact.onrender.com',assign:value=>navigated=value},history:{replaceState(){}},
    crypto:webcrypto,URL,URLSearchParams,Blob,Uint8Array,setTimeout,fetch:fetchImpl};
  vm.runInNewContext(html.match(/<script[^>]*>([\s\S]*)<\/script>/)[1],context);
  return {node,buttons,storage,navigated:()=>navigated,async click(id){return node(id).events.click();}};
}
async function until(predicate){for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setImmediate(resolve));}assert.ok(predicate(),'browser operation completed');}

test('browser backs up key, purchases, restores, and recovers a lost delivery response without a second charge',async()=>{
  const storage=new Map();let balance=0,paid=false,loseResponse=true,owner='';const requests=[];const results=new Map();
  const orderId='ORDER123456789';
  const fetchImpl=async(path,options)=>{
    requests.push({path,options});let body={};const key=options.headers['X-FreshFact-Key'];
    assert.match(key,/^ffk_[a-f0-9]{64}$/);
    if(path==='/api/credits/account'){owner=owner||key;body={balance};}
    else if(path==='/api/credits/balance')body={balance};
    else if(path==='/api/credits/orders'&&options.method==='GET')body={orders:[]};
    else if(path==='/api/credits/orders'){
      assert.equal(key,owner);assert.equal(JSON.parse(options.body).pack,'starter');
      body={orderId,approvalUrl:'https://www.paypal.com/checkoutnow?token='+orderId};
    }else if(path==='/api/credits/capture'){
      assert.equal(JSON.parse(options.body).orderId,orderId);if(!paid){balance+=200;paid=true;}body={balance,credits:200};
    }else if(path.startsWith('/api/evidence?')){
      const id=options.headers['Idempotency-Key'];
      if(!results.has(id)){balance--;results.set(id,{data:{text:'Buyer receipt'},receipt:{receiptId:'sample'}});}
      if(loseResponse){loseResponse=false;throw new Error('Connection lost after debit');}
      return new Response(JSON.stringify(results.get(id)),{headers:{'X-FreshFact-Credits-Remaining':String(balance)}});
    }else throw new Error('Unexpected route '+path);
    return new Response(JSON.stringify(body),{status:200});
  };
  let page=browser(storage,fetchImpl);
  await page.click('create');assert.equal(page.node('balance').textContent,'0');
  assert.ok(page.buttons.every(b=>b.disabled));
  await page.click('backup');page.node('saved').checked=true;page.node('saved').events.change();
  assert.ok(page.buttons.every(b=>!b.disabled));
  await page.buttons[0].events.click();assert.match(page.navigated(),/^https:\/\/www.paypal.com\//);
  assert.ok(storage.has('freshfact-credit-key-live-purchase'));
  page=browser(storage,fetchImpl,'?paypal=return&token='+orderId);
  await until(()=>page.node('status').textContent.startsWith('Purchase confirmed.'));
  assert.equal(page.node('balance').textContent,'200');assert.ok(!storage.has('freshfact-credit-key-live-purchase'));
  page.node('source').value='https://example.com/article';
  await page.click('retrieve');assert.equal(balance,199);assert.match(page.node('status').textContent,/Connection lost/);
  await page.click('retrieve');assert.equal(balance,199);assert.match(page.node('result').textContent,/Buyer receipt/);
  const uses=requests.filter(r=>r.path.startsWith('/api/evidence?'));
  assert.equal(uses.length,2);assert.equal(uses[0].options.headers['Idempotency-Key'],uses[1].options.headers['Idempotency-Key']);
  assert.ok(!storage.has('freshfact-credit-key-live-request'));
  const restored=browser(new Map(),fetchImpl);restored.node('restore').value=owner;await restored.click('restore-button');
  assert.equal(restored.node('balance').textContent,'199');
});
