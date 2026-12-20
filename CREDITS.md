# FreshFact prepaid credits

Implementation: 200 credits for $5 USD or 500 for $10 USD, using PayPal Orders v2. Evidence costs 1 credit. Verify and Wikipedia Research cost 2 credits each when those products are enabled. These pack prices differ from the existing per-request USDC prices; neither is described as a discount over the other.

## Status and launch gate

The credit checkout is disabled by default. A saved Live setting or successful Render redeploy alone does not establish that payments work. Do not announce sales until the production checks below pass.

Required configuration:

- `DATABASE_URL`: durable PostgreSQL connection string. Prefer the internal URL of a database in the existing Oregon workspace/region. Do not use ephemeral service files to hold balances.
- `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET`: from the same PayPal app and environment. A compatibility fallback reads the previously configured `PAYPAY-CLIENT_SECRET` key. Never commit credentials or print their values.
- `PAYPAL_MODE`: exactly `live` or `sandbox`. Each mode has separate accounts, balances, orders and usage records.
- `FRESHFACT_CREDITS_ENABLED=true`: explicit activation after storage is connected.
- `FRESHFACT_EVIDENCE_ENABLED=true`: required to create new credit purchases. Existing account balances and purchase confirmations remain accessible during product pauses.

There is no new database provisioned by this change. Paid infrastructure requires the owner's cost approval. Current Render pricing lists the smallest paid database at $6/month plus storage at $0.30/GB/month; 1 GB would be about $6.30/month before taxes or other usage. A free database expires after 30 days and is unsuitable as the long-term home of non-expiring purchased balances.

## Customer flow

1. `/credits` creates a random private credit key in the browser. Only its SHA-256 hash is stored server-side. A buyer must acknowledge saving a backup before paying.
2. A checkout request stores the account, fixed pack, price and checkout ID before contacting PayPal. The same checkout ID uses a deterministic PayPal request ID on retries.
3. The buyer approves on PayPal's own website. PayPal sends the browser back to `/credits`; no private credit key is in any URL.
4. The authenticated server reads and, if needed, captures that exact merchant order. It validates completed capture status, order identity, purchase identity, USD currency and the exact pack amount. A pending or failed capture does not fund a balance.
5. The capture ID is unique. Recording the capture and incrementing the balance occur in one database transaction. Lost responses can be recovered by checking the existing order and repeating confirmation without creating another payment.
6. Restoring a backed-up key on a different device restores its server-side balance. Authenticated order history recovers a pending purchase if browser checkout state was lost.
7. Requests to the existing API use `X-FreshFact-Key` and `Idempotency-Key`. FreshFact prepares a usable result, then stores that result and decrements the balance atomically. Repeating the same input with the same request ID returns the saved result without another charge, even if the original source has since gone offline.
8. Insufficient balance, rejected input and failed preparation do not spend credits. A request cannot combine credit and USDC payment methods. The existing x402 flow remains available at `/checkout/usdc`.

## Agent usage

Keep the key in your own environment or secret store, not in a query string, issue, screenshot or prompt shared with others.

```sh
curl --get 'https://fresh-fact.onrender.com/api/evidence' \
  --data-urlencode 'url=https://example.com/article' \
  -H "X-FreshFact-Key: $FRESHFACT_CREDIT_KEY" \
  -H 'Idempotency-Key: evidence-order-unique-0001'
```

Reuse that request ID only for retrying the identical request. Each new use needs a fresh ID. The response headers report `X-FreshFact-Credits-Remaining`, `X-FreshFact-Credits-Cost` and `X-FreshFact-Replayed`. USDC clients continue to use their established headers.

## Verification

`npm test` covers the existing x402 delivery checks and eight new credit tests. The new tests run the PostgreSQL engine locally through PGlite and use a mocked PayPal provider. They verify credited ownership, exact amount validation, concurrent duplicate debits, insufficient funds, duplicate capture rollback, persistence across reopen, pending capture recovery, HTTP purchase-to-use-to-replay, error paths, origin restrictions and execution of the generated browser script through key backup, checkout, capture, recovery of a lost receipt response, and restore on another browser. PGlite serializes its local connections; this is not a multi-instance production load test. Production SQL also locks each account row for balance changes.

Before activation for customers:

- Provision durable production PostgreSQL with an agreed budget and backup/recovery policy. Connect it privately and confirm the schema initialized successfully.
- Validate Live PayPal authentication without displaying credentials. Startup makes one OAuth request when credentials are configured; `/health` exposes only the environment and authentication status. This check creates no order and moves no money. Confirm the newly entered client ID and secret belong to the same app; the connector can see environment variable names only.
- Exercise the browser flow, key backup and restore, and recovery from a lost checkout response.
- Use an explicitly authorized buyer account for a real purchase. No owner/test transaction should be counted as an organic customer. Verify the captured amount, exactly one credit addition, and the resulting server-side balance.
- Request a real Evidence Receipt using credits. Verify useful delivered text, exact deduction, an identical retry with no extra debit, a failed source with no deduction, and persisted balance after redeployment.
- Confirm how refunds and chargebacks will be handled before broad promotion. This first implementation does not automatically process PayPal refund/dispute webhooks or issue refunds. No webhook signing/verification is bypassed. Staff must reconcile disputed orders and balances; key loss without a saved backup has no automatic account recovery.
- Monitor `credit_checkout_view`, `credit_order_started`, `credit_order_created`, `credit_purchase_confirmed` and `credit_delivery` events. Logs omit private keys, provider credentials and full payment payloads. A page view or unsigned API probe is not a buyer or a sale.

## Deployment and rollback

Missing configuration or a database initialization failure disables credit operations and payment creation while leaving the existing API process available. Disable `FRESHFACT_CREDITS_ENABLED` to stop this feature; retain the database and its backups. Do not delete customer records, balances or idempotency entries during rollback. Saved delivery JSON is retained with the usage ledger so retries remain recoverable; monitor storage use as purchases increase.
