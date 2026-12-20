const crypto = require('node:crypto');

class CreditError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
function keyHash(key) {
  if (!/^ffk_[a-f0-9]{64}$/.test(key || '')) throw new CreditError(401, 'INVALID_CREDIT_KEY', 'Use your saved FreshFact credit key.');
  return crypto.createHash('sha256').update(key).digest('hex');
}
function validRequestId(id) {
  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(id || '')) throw new CreditError(400, 'INVALID_REQUEST_ID', 'Provide a unique Idempotency-Key of 16–80 letters, numbers, underscores or hyphens. Reuse it only when retrying the same operation.');
  return id;
}

class CreditStore {
  constructor(pool, mode) { this.pool = pool; this.mode = mode; }
  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ff_credit_accounts (
        mode text NOT NULL, key_hash text NOT NULL, balance integer NOT NULL DEFAULT 0 CHECK(balance >= 0),
        created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(mode, key_hash)
      );
      CREATE TABLE IF NOT EXISTS ff_credit_orders (
        mode text NOT NULL, checkout_id text NOT NULL, key_hash text NOT NULL,
        pack text NOT NULL, cents integer NOT NULL, credits integer NOT NULL,
        order_id text, approval_url text, capture_id text, credited_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(mode, checkout_id),
        UNIQUE(mode, order_id), UNIQUE(mode, capture_id),
        FOREIGN KEY(mode, key_hash) REFERENCES ff_credit_accounts(mode, key_hash)
      );
      CREATE TABLE IF NOT EXISTS ff_credit_uses (
        mode text NOT NULL, key_hash text NOT NULL, request_id text NOT NULL,
        input_hash text NOT NULL, cost integer NOT NULL CHECK(cost > 0), result jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(mode, key_hash, request_id),
        FOREIGN KEY(mode, key_hash) REFERENCES ff_credit_accounts(mode, key_hash)
      );
    `);
  }
  async transaction(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }
  async account(key) {
    const hash = keyHash(key);
    await this.pool.query('INSERT INTO ff_credit_accounts(mode,key_hash) VALUES($1,$2) ON CONFLICT DO NOTHING', [this.mode,hash]);
    return this.balance(key);
  }
  async balance(key) {
    const { rows } = await this.pool.query('SELECT balance FROM ff_credit_accounts WHERE mode=$1 AND key_hash=$2', [this.mode,keyHash(key)]);
    if (!rows[0]) throw new CreditError(401, 'UNKNOWN_CREDIT_KEY', 'This credit key is not registered in this payment environment.');
    return rows[0].balance;
  }
  async createCheckout(key, id, pack) {
    const hash = keyHash(key); validRequestId(id);
    await this.balance(key);
    await this.pool.query(`INSERT INTO ff_credit_orders(mode,checkout_id,key_hash,pack,cents,credits)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [this.mode,id,hash,pack.id,pack.cents,pack.credits]);
    const { rows } = await this.pool.query('SELECT * FROM ff_credit_orders WHERE mode=$1 AND checkout_id=$2', [this.mode,id]);
    const order = rows[0];
    if (order.key_hash !== hash || order.pack !== pack.id) throw new CreditError(409,'REQUEST_ID_REUSED','Use a new checkout ID for a different purchase.');
    return order;
  }
  async saveOrder(id, orderId, approvalUrl) {
    await this.pool.query(`UPDATE ff_credit_orders SET order_id=$3,approval_url=$4
      WHERE mode=$1 AND checkout_id=$2 AND (order_id IS NULL OR order_id=$3)`, [this.mode,id,orderId,approvalUrl]);
  }
  async order(key, orderId) {
    const { rows } = await this.pool.query('SELECT * FROM ff_credit_orders WHERE mode=$1 AND order_id=$2 AND key_hash=$3', [this.mode,orderId,keyHash(key)]);
    if (!rows[0]) throw new CreditError(404,'UNKNOWN_ORDER','No purchase with this order ID belongs to your credit key.');
    return rows[0];
  }
  async orders(key) {
    await this.balance(key);
    const {rows}=await this.pool.query(`SELECT checkout_id,order_id,pack,credits,credited_at,created_at
      FROM ff_credit_orders WHERE mode=$1 AND key_hash=$2 AND order_id IS NOT NULL ORDER BY created_at DESC LIMIT 20`,[this.mode,keyHash(key)]);
    return rows;
  }
  async credit(key, orderId, captureId) {
    const hash = keyHash(key);
    return this.transaction(async client => {
      // All changes to a balance acquire the same row lock first.
      const account = (await client.query('SELECT balance FROM ff_credit_accounts WHERE mode=$1 AND key_hash=$2 FOR UPDATE', [this.mode,hash])).rows[0];
      const order = (await client.query('SELECT * FROM ff_credit_orders WHERE mode=$1 AND order_id=$2 AND key_hash=$3 FOR UPDATE',[this.mode,orderId,hash])).rows[0];
      if (!account || !order) throw new CreditError(404,'UNKNOWN_ORDER','Purchase not found.');
      if (order.credited_at) return { balance: account.balance, credits: order.credits, repeated: true };
      await client.query('UPDATE ff_credit_orders SET capture_id=$3,credited_at=now() WHERE mode=$1 AND order_id=$2',[this.mode,orderId,captureId]);
      const updated = await client.query('UPDATE ff_credit_accounts SET balance=balance+$3 WHERE mode=$1 AND key_hash=$2 RETURNING balance',[this.mode,hash,order.credits]);
      return { balance: updated.rows[0].balance, credits: order.credits, repeated: false };
    });
  }
  async previous(key, id, inputHash) {
    const { rows } = await this.pool.query('SELECT input_hash,result,cost FROM ff_credit_uses WHERE mode=$1 AND key_hash=$2 AND request_id=$3',[this.mode,keyHash(key),validRequestId(id)]);
    if (!rows[0]) return null;
    if (rows[0].input_hash !== inputHash) throw new CreditError(409,'REQUEST_ID_REUSED','This request ID was already used for different input.');
    return rows[0];
  }
  async spend(key, id, inputHash, cost, result) {
    const hash = keyHash(key); validRequestId(id);
    if (!Number.isSafeInteger(cost) || cost < 1 || !result) throw new Error('INVALID_CREDIT_DELIVERY');
    return this.transaction(async client => {
      const account = (await client.query('SELECT balance FROM ff_credit_accounts WHERE mode=$1 AND key_hash=$2 FOR UPDATE',[this.mode,hash])).rows[0];
      if (!account) throw new CreditError(401,'UNKNOWN_CREDIT_KEY','Credit key not registered.');
      const previous = (await client.query('SELECT * FROM ff_credit_uses WHERE mode=$1 AND key_hash=$2 AND request_id=$3',[this.mode,hash,id])).rows[0];
      if (previous) {
        if (previous.input_hash !== inputHash) throw new CreditError(409,'REQUEST_ID_REUSED','This request ID was already used for different input.');
        return { result: previous.result, balance: account.balance, cost: previous.cost, repeated: true };
      }
      if (account.balance < cost) throw new CreditError(402,'INSUFFICIENT_CREDITS','Buy more credits at /credits. No credits were deducted.');
      await client.query('INSERT INTO ff_credit_uses(mode,key_hash,request_id,input_hash,cost,result) VALUES($1,$2,$3,$4,$5,$6)',[this.mode,hash,id,inputHash,cost,JSON.stringify(result)]);
      const updated = await client.query('UPDATE ff_credit_accounts SET balance=balance-$3 WHERE mode=$1 AND key_hash=$2 RETURNING balance',[this.mode,hash,cost]);
      return { result, balance: updated.rows[0].balance, cost, repeated: false };
    });
  }
}
module.exports = { CreditStore, CreditError, keyHash, validRequestId };
