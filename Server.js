const { normalizePlaygroundPayment } = require("./paymentClientCompatibility");
const { sendCheckoutPage } = require("./checkoutPage");
const { createCredits } = require("./creditRoutes");
const express = require("express");
const crypto = require("crypto");
const { createRequestTelemetry } = require("./requestTelemetry");
const requestTelemetry = createRequestTelemetry();
const dns = require("dns").promises;
const net = require("net");
const { Agent } = require("undici");
const { validateSources, validateClaim, validateQuery, evidenceFromPage, searchWikipedia } = require("./products");
const { extractReadableText } = require("./readableText");
const { PreflightError, createPreflightGate, isUnpaidEmptyPost } = require("./preflightGate");
const { isPrivateDeliveryTest } = require("./privateDeliveryTest");
const { sendDelivery } = require("./deliveryJson");
const { evidenceIsEnabled, isPublicEvidenceRequest } = require("./evidenceRelease");
const { methodRequirement, methodIsAllowed } = require("./paidRouteMethods");
const { SOURCE_CACHE_HEADERS, sourceFreshness } = require("./sourceFreshness");
const { createEvidenceReceipt } = require("./evidenceReceipt");
const { siteHead, siteSecurity, registerSiteAssets } = require("./siteMetadata");
const { buildX402Manifest } = require("./x402Manifest");
const evidenceEnabled = evidenceIsEnabled();

const { createProductPreparers } = require("./productDelivery");
const productsEnabled = process.env.FRESHFACT_PRODUCTS_ENABLED === "true";
const productStatus = productsEnabled ? "Evidence, Verify and Wikipedia Research are available." : "Evidence is available; Verify and Research remain paused.";
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(siteSecurity);

const port = process.env.PORT || 3000;
const MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 30000;
const MAX_CHARS = 50000;
const FETCH_TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 5;
const PAID_PATHS = new Set(["/api/evidence", "/api/verify", "/api/research"]);
// Validate the address used by the socket itself, including after DNS changes.
const publicDispatcher = new Agent({
  connect: {
    lookup(hostname, options, callback) {
      dns.lookup(hostname, options).then((result) => {
        const addresses = Array.isArray(result) ? result : [result];
        if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
          callback(new Error("PRIVATE_TARGET"));
          return;
        }
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      }).catch(callback);
    },
  },
});

function isPrivateIPv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) {
    return false;
  }

  const [a, b] = parts;

  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 0 && parts[2] === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && parts[2] === 100) ||
    (a === 203 && b === 0 && parts[2] === 113) ||
    a >= 224
  );
}

function isPrivateIPv6(ip) {
  const normalized = ip.toLowerCase();
  if (normalized.startsWith("::ffff:")) {
    const embedded = normalized.slice(7);
    if (net.isIP(embedded) === 4) return isPrivateIPv4(embedded);
  }

  return (
    normalized === "::1" ||
    normalized === "::" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb") ||
    normalized.startsWith("::ffff:127.") ||
    normalized.startsWith("::ffff:10.") ||
    normalized.startsWith("::ffff:192.168.")
  );
}

function isPrivateAddress(ip) {
  const family = net.isIP(ip);

  if (family === 4) return isPrivateIPv4(ip);
  if (family === 6) return isPrivateIPv6(ip);

  return true;
}

async function assertPublicUrl(rawUrl) {
  let parsed;

  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("INVALID_URL");
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("UNSUPPORTED_PROTOCOL");
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.hostname === "localhost"
  ) {
    throw new Error("PRIVATE_TARGET");
  }

  const addresses = await dns.lookup(parsed.hostname, {
    all: true,
    verbatim: true,
  });

  if (!addresses.length) {
    throw new Error("DNS_LOOKUP_FAILED");
  }

  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error("PRIVATE_TARGET");
  }

  return parsed;
}

function collapseWhitespace(value) {
  return String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .replace(/ *\n */g, "\n")
    .trim();
}

function firstNonEmpty(values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function toIsoOrNull(value) {
  if (!value) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toISOString();
}

function paymentTelemetry(req, statusCode) {
  if (!PAID_PATHS.has(req.path)) return {};
  if (req.creditContext || req.creditPayment) return {
    paymentPresented: true,
    paymentMethod: "credits",
    deliverySucceeded: Boolean(req.creditPayment) && statusCode >= 200 && statusCode < 300,
  };

  const encoded = req.get("PAYMENT-SIGNATURE") || req.get("X-PAYMENT");
  if (!encoded) return { paymentPresented: false };

  let payerFingerprint = null;

  try {
    const payment = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    const payer = payment?.payload?.authorization?.from;

    if (typeof payer === "string" && /^0x[0-9a-f]{40}$/i.test(payer)) {
      payerFingerprint = crypto
        .createHash("sha256")
        .update(payer.toLowerCase())
        .digest("hex")
        .slice(0, 16);
    }
  } catch {
    // Payment middleware remains authoritative; telemetry must never affect a request.
  }

  return {
    paymentPresented: true,
    deliverySucceeded: statusCode >= 200 && statusCode < 300,
    ...(payerFingerprint ? { payerFingerprint } : {}),
  };
}

async function fetchPublicText(initialUrl) {
  let current = await assertPublicUrl(initialUrl);
  const redirectChain = [];

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      FETCH_TIMEOUT_MS
    );

    const started = Date.now();

    let response;

    try {
      response = await fetch(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        dispatcher: publicDispatcher,
        headers: {
          ...SOURCE_CACHE_HEADERS,
          Accept: "text/html,text/plain,application/xhtml+xml;q=0.9,*/*;q=0.1",
          "User-Agent": "FreshFactEvidenceBot/1.0 (+https://fresh-fact.onrender.com)",
        },
      });
    } catch (error) {
      clearTimeout(timeout);
      throw error;
    }

    const fetchMs = Date.now() - started;

    if (
      [301, 302, 303, 307, 308].includes(response.status)
    ) {
      const location = response.headers.get("location");

      if (!location) {
        clearTimeout(timeout);
        throw new Error("REDIRECT_WITHOUT_LOCATION");
      }

      if (hop >= MAX_REDIRECTS) {
        clearTimeout(timeout);
        throw new Error("TOO_MANY_REDIRECTS");
      }

      const next = new URL(location, current);
      clearTimeout(timeout);
      await assertPublicUrl(next.toString());

      redirectChain.push({
        from: current.toString(),
        status: response.status,
        to: next.toString(),
      });

      current = next;
      continue;
    }

    const contentType =
      response.headers.get("content-type") || "";

    if (
      !contentType.includes("text/html") &&
      !contentType.includes("text/plain") &&
      !contentType.includes("application/xhtml+xml")
    ) {
      clearTimeout(timeout);
      throw new Error("UNSUPPORTED_CONTENT_TYPE");
    }

    const declaredLength = Number(
      response.headers.get("content-length")
    );

    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_BYTES
    ) {
      clearTimeout(timeout);
      throw new Error("CONTENT_TOO_LARGE");
    }

    const chunks = [];
    let received = 0;
    try {
      for await (const chunk of response.body) {
        received += chunk.length;
        if (received > MAX_BYTES) {
          await response.body.cancel().catch(() => {});
          throw new Error("CONTENT_TOO_LARGE");
        }
        chunks.push(chunk);
      }
    } finally {
      clearTimeout(timeout);
    }
    const buffer = Buffer.concat(chunks);

    return {
      response,
      body: buffer.toString("utf8"),
      finalUrl: current.toString(),
      redirectChain,
      fetchMs,
      bytes: buffer.length,
      contentType,
    };
  }

  throw new Error("TOO_MANY_REDIRECTS");
}

async function start() {
  const { load } = await import("cheerio");
  const credits = await createCredits({ purchasesEnabled: evidenceEnabled, verifyPayPal: true });

  const { paymentMiddleware, x402ResourceServer } =
    await import("@x402/express");

  const { ExactEvmScheme } =
    await import("@x402/evm/exact/server");

  const { createCdpFacilitatorClient } =
    await import("@coinbase/cdp-sdk/x402");

  const { declareDiscoveryExtension, bazaarResourceServerExtension } =
    await import("@x402/extensions/bazaar");

  const payTo = process.env.FRESHFACT_PAY_TO;

  if (!payTo) {
    throw new Error(
      "FRESHFACT_PAY_TO environment variable is missing"
    );
  }

  const facilitator = createCdpFacilitatorClient();

  const resourceServer = new x402ResourceServer(facilitator)
    .register("eip155:8453", new ExactEvmScheme())
    .registerExtension(bazaarResourceServerExtension);

  const evidenceDiscovery = declareDiscoveryExtension({
    input: {
      url: "https://example.com",
      maxChars: DEFAULT_MAX_CHARS,
    },
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          format: "uri",
          description: "Public HTTP or HTTPS URL to retrieve.",
        },
        maxChars: {
          type: "integer",
          minimum: 1000,
          maximum: MAX_CHARS,
          default: DEFAULT_MAX_CHARS,
        },
      },
      required: ["url"],
    },
    output: {
      type: "json",
      example: {
        service: "FreshFact Evidence",
        receipt: {
          receiptId: "ffr_0123456789abcdef0123456789abcdef",
          receiptVersion: "1.0",
          subjectUrl: "https://example.com/",
          citations: [{ id: "section-1", type: "p", start: 0, end: 29, textHash: "sha256-hex" }],
        },
        source: {
          finalUrl: "https://example.com/",
          httpStatus: 200,
        },
        freshness: {
          retrievedAt: "2026-01-01T00:00:00.000Z",
        },
        integrity: {
          algorithm: "sha256",
          contentHash: "sha256-hex",
        },
        data: {
          text: "Current extracted source text",
        },
      },
      schema: {
        type: "object",
        properties: {
          service: { type: "string" },
          receipt: { type: "object" },
          source: { type: "object" },
          freshness: { type: "object" },
          integrity: { type: "object" },
          data: { type: "object" },
        },
        required: ["service", "receipt", "source", "freshness", "integrity", "data"],
      },
    },
  });

  const verifyDiscovery = declareDiscoveryExtension({
    method: "POST",
    bodyType: "json",
    input: { claim: "A sample claim to check against supplied sources", urls: ["https://example.com"] },
    inputSchema: {
      type: "object",
      properties: {
        claim: { type: "string", minLength: 8, maxLength: 300 },
        urls: { type: "array", minItems: 1, maxItems: 3, items: { type: "string" } },
      },
      required: ["claim", "urls"],
    },
    output: {
      type: "json",
      example: { service: "FreshFact Verify", assessment: "related_passages_found", sources: [] },
      schema: { type: "object", properties: {
        service: { type: "string" }, assessment: { type: "string" }, sources: { type: "array" },
      }, required: ["service", "assessment", "sources"] },
    },
  });

  const researchDiscovery = declareDiscoveryExtension({
    method: "POST",
    bodyType: "json",
    input: { query: "solar power" },
    inputSchema: { type: "object", properties: {
      query: { type: "string", minLength: 3, maxLength: 300 },
    }, required: ["query"] },
    output: { type: "json", example: { service: "FreshFact Research", scope: "English Wikipedia", sources: [] },
      schema: { type: "object", properties: {
        service: { type: "string" }, scope: { type: "string" }, sources: { type: "array" },
      }, required: ["service", "scope", "sources"] } },
  });

  const routes = {
    "GET /api/evidence": {
      accepts: {
        scheme: "exact",
        price: "$0.01",
        network: "eip155:8453",
        payTo,
        maxTimeoutSeconds: 300,
      },
      description:
        "Create an audit-ready evidence receipt for a public web page: exact normalized text, citation offsets and section hashes, source provenance, retrieval time, redirects, freshness signals, and a SHA-256 content hash. Use when an agent must preserve what it saw for later review. FreshFact prepares and validates the complete response before requesting payment. Priced $0.01 per call in USDC on Base; no truth verdict is provided.",
      mimeType: "application/json",
      serviceName: "FreshFact Evidence",
      tags: ["web", "evidence", "freshness", "research", "agents", "provenance", "audit", "verification", "retrieval", "fetch"],
      extensions: evidenceDiscovery,
    },
    "POST /api/verify": {
      accepts: { scheme: "exact", price: "$0.02", network: "eip155:8453", payTo, maxTimeoutSeconds: 300 },
      description: "Given a claim and one to three public source URLs, retrieve those pages and return passages that share significant terms with the claim, each with its source URL, retrieval timestamp, and a SHA-256 content hash. Returns lexical term overlap only: termCoverage is not a truth verdict, and a returned passage may contradict the claim. Use to locate citable passages, not to adjudicate. Priced $0.02 per call in USDC on Base.",
      mimeType: "application/json", serviceName: "FreshFact Verify",
      tags: ["evidence", "claim", "source", "verification", "agents", "provenance", "passages", "citations"], extensions: verifyDiscovery,
    },
    "POST /api/research": {
      accepts: { scheme: "exact", price: "$0.02", network: "eip155:8453", payTo, maxTimeoutSeconds: 300 },
      description: "Search English Wikipedia for a query and retrieve up to three matching pages, returning related passages with source URLs, retrieval timestamps, and SHA-256 content hashes. Coverage is English Wikipedia only: this is not a live-web search and returns no truth verdict. Use when an agent needs Wikipedia-sourced passages with provenance attached. Priced $0.02 per call in USDC on Base.",
      mimeType: "application/json", serviceName: "FreshFact Research",
      tags: ["research", "wikipedia", "evidence", "agents", "provenance", "passages", "citations"], extensions: researchDiscovery,
    },
  };

  app.use((req, res, next) => {
    const started = Date.now();
    req.telemetryRequestId = crypto.randomUUID();

    res.on("finish", () => {
      console.log(
        JSON.stringify({
          type: "request",
          requestId: req.telemetryRequestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Date.now() - started,
          at: new Date().toISOString(),
          ...paymentTelemetry(req, res.statusCode),
          ...requestTelemetry(req),
        })
      );
    });

    next();
  });

  // Public stateless APIs support wallet clients hosted on other origins.
  app.use((req, res, next) => {
    if (!PAID_PATHS.has(req.path)) return next();
    // This client's display still reads the v1 amount label for v2 quotes.
    // Keep canonical v2 amount and only add an identical display alias.
    if (req.get("Origin") === "https://playground.x402instant.com") {
      if (typeof req.headers["payment-signature"] === "string") {
        req.headers["payment-signature"] = normalizePlaygroundPayment(req.headers["payment-signature"]);
      }

      const setHeader = res.setHeader.bind(res);
      res.setHeader = (name, value) => {
        if (String(name).toLowerCase() === "payment-required" && typeof value === "string") {
          try {
            const quote = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
            if (quote.x402Version === 2 && Array.isArray(quote.accepts)) {
              quote.accepts = quote.accepts.map((offer) => ({ ...offer, maxAmountRequired: offer.amount }));
              value = Buffer.from(JSON.stringify(quote)).toString("base64");
            }
          } catch { /* Preserve the original header if it cannot be decoded. */ }
        }
        return setHeader(name, value);
      };
    }
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, PAYMENT-SIGNATURE, X-PAYMENT, X-FreshFact-Key, Authorization, Idempotency-Key");
    res.set("Access-Control-Expose-Headers", "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, X-FreshFact-Credits-Remaining, X-FreshFact-Credits-Cost, X-FreshFact-Replayed");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });

  app.use(express.json({ limit: "16kb", type: "application/json" }));
  credits.mount(app);
  app.use(credits.authenticate);

  app.use((error, req, res, next) => {
    if (error instanceof SyntaxError && error.status === 400 && "body" in error) {
      return res.status(400).json({
        error: "INVALID_JSON",
        message: "Request body must be valid JSON.",
      });
    }

    next(error);
  });

  app.post(["/api/verify", "/api/research"], async (req, res, next) => {
    try {
      // Bazaar validates POST discovery by probing without a request body.
      // The unpaid probe must reach x402; actual paid retries still validate.
      if (isUnpaidEmptyPost(req)) return next();
      if (req.path === "/api/verify") {
        req.validatedClaim = validateClaim(req.body?.claim);
        req.validatedUrls = validateSources(req.body?.urls);
        await Promise.all(req.validatedUrls.map((url) => assertPublicUrl(url)));
      } else {
        req.validatedQuery = validateQuery(req.body?.query);
      }
      next();
    } catch (error) {
      const invalid = ["INVALID_URL", "UNSUPPORTED_PROTOCOL", "PRIVATE_TARGET"].includes(error.message) ||
        error.message.startsWith("Provide ");
      res.status(invalid ? 400 : 502).json({
        error: invalid ? "INVALID_INPUT" : "SOURCE_UNAVAILABLE",
        message: invalid ? error.message : "Could not validate source availability.",
      });
    }
  });

  registerSiteAssets(app);

  app.get("/.well-known/x402.json", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(buildX402Manifest(routes, { evidenceEnabled, productsEnabled }));
  });

  // List public browsing pages, never paid API requests or buyer receipts.
  app.get("/sitemap.xml", (req, res) => {
    res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://fresh-fact.onrender.com/</loc></url>
</urlset>`);
  });

  app.get("/robots.txt", (req, res) => {
    res.type("text/plain").send("User-agent: *\nAllow: /\nSitemap: https://fresh-fact.onrender.com/sitemap.xml\n");
  });

  app.get("/", (req, res) => {
    const baseUrl = `${req.protocol}://${req.get("host")}`;
    const nonce = crypto.randomBytes(18).toString("base64");
    res.set("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);

    res.type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>FreshFact Evidence</title>
  <meta name="description" content="Audit-ready web evidence receipts for AI agents.">
  ${siteHead({ nonce })}
  <style nonce="${nonce}">
    body{font-family:system-ui,-apple-system,sans-serif;max-width:900px;margin:0 auto;padding:48px 22px;line-height:1.55}
    code,pre{background:#f3f3f3;border-radius:8px}pre{padding:14px;overflow:auto}
    .price{font-size:1.25rem;font-weight:700}
  </style>
</head>
<body>
  <h1>FreshFact Evidence Receipt</h1>
  <p>Audit-ready web evidence for AI agents.</p>
  <p>Give FreshFact a public URL and receive the exact normalized text an agent saw, citation-ready section offsets and hashes, source provenance, retrieval time, freshness signals and a unique receipt ID.</p>
  <p class="price">${evidenceEnabled ? "$0.01 USDC per request on Base." : "Purchases paused during quality review."}</p>
  ${credits.available ? '<p><a href="/credits">Buy API credits with PayPal: 200 for $5 or 500 for $10</a></p>' : ""}
  ${evidenceEnabled ? '<p><a href="/checkout/usdc">Buy an Evidence Receipt with a Base wallet</a></p>' : ""}

  <h2>Paid endpoint</h2>
  <pre>GET ${baseUrl}/api/evidence?url=https%3A%2F%2Fexample.com</pre>

  <h2>${productsEnabled ? "More available products" : "Planned products · purchases unavailable"}</h2>
  <p><strong>FreshFact Verify · $0.02:</strong> POST /api/verify with JSON {"claim":"...","urls":["https://example.com"]}. Returns relevant passages and source fingerprints. It does not make a truth determination.</p>
  <p><strong>FreshFact Research · $0.02:</strong> POST /api/research with JSON {"query":"..."}. Searches English Wikipedia and retrieves up to three pages. It does not search the live web.</p>

  <h2>What you receive</h2>
  <ul>
    <li>Unique evidence receipt ID and version</li>
    <li>Citation-ready section offsets and per-section hashes</li>
    <li>Source retrieval time and reported cache age</li>
    <li>Clean extracted page text</li>
    <li>Source and final URLs plus redirects</li>
    <li>Page metadata and dates when available</li>
    <li>HTTP freshness signals</li>
    <li>SHA-256 hash of returned normalized text</li>
    <li>Retrieval timestamp and fetch timing</li>
  </ul>

  <h2>Machine access</h2>
  <p><a href="/openapi.json">OpenAPI</a> · <a href="/llms.txt">llms.txt</a> · <a href="/.well-known/x402-catalog.json">Discovery metadata</a> · <a href="/health">Health</a></p>

  <p>${evidenceEnabled ? (productsEnabled ? "Product output is delivered after successful payment settlement. Verify locates related passages, not truth verdicts. Research searches English Wikipedia only." : "Evidence output is delivered after successful payment settlement. Verify and Research remain unavailable for purchase.") : "Paid routes and machine discovery are unavailable until product quality has been verified."}</p>
</body>
</html>`);
  });

  app.get("/checkout", (req, res) => {
    if (credits.available) return res.redirect(302, "/credits");
    return sendCheckoutPage(res, { payTo, evidenceEnabled });
  });
  app.get("/checkout/usdc", (req, res) => sendCheckoutPage(res, { payTo, evidenceEnabled }));

  app.get("/health", (req, res) => {
    res.json({
      ok: true,
      status: "ok",
      service: "FreshFact Evidence",
      product: "FreshFact Evidence",
      evidenceStatus: evidenceEnabled ? "active" : "paused",
      verifyStatus: productsEnabled ? "active" : "paused",
      researchStatus: productsEnabled ? "active" : "paused",
      creditsStatus: credits.available ? "active" : "unavailable",
      creditPaymentMode: credits.mode,
      paypalStatus: credits.paypalStatus,
      release: process.env.RENDER_GIT_COMMIT || "local",
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/llms.txt", (req, res) => {
    const baseUrl = `${req.protocol}://${req.get("host")}`;

    res.type("text/plain").send(
`# FreshFact

Status: ${evidenceEnabled ? (productsEnabled ? "Evidence ($0.01), Verify ($0.02) and Wikipedia Research ($0.02) are active on Base USDC." : "Evidence is active at $0.01 USDC per request on Base. Verify and Research are paused.") : "paused for output quality review. Paid routes return HTTP 503 before payment, so no payment is accepted while paused."}

FreshFact creates audit-ready web evidence receipts for software agents over x402. Each receipt identifies the exact normalized text delivered, provides citation offsets and section hashes, and records source provenance and retrieval time. Sources may serve cached copies; sourceCacheAgeSeconds reports the upstream cache age when available, while retrievedAt is the retrieval timestamp. FreshFact requests cache revalidation but cannot guarantee the source honors it.

## Paid endpoint
GET ${baseUrl}/api/evidence?url=<public-http-or-https-url>&maxChars=30000

Price: $0.01 USDC
Network: Base mainnet (eip155:8453)

${credits.available ? "Prepaid alternative: buy 200 credits for $5 or 500 for $10 at " + baseUrl + "/credits. Evidence costs 1 credit; Verify and Research cost 2 credits when active. Send X-FreshFact-Key and a unique Idempotency-Key (16–80 letters, numbers, hyphens or underscores). Reuse the same ID for an identical retry; the saved result is returned without another debit. Never combine a credit key with a USDC payment header. GET /api/credits/balance checks remaining credits. Keep keys private and save a backup before paying." : ""}

${productsEnabled ? "Available: POST /api/verify ($0.02) accepts claim and urls; POST /api/research ($0.02) accepts query." : "Planned, unavailable for purchase:"} Verify finds related passages in supplied public pages; Research searches English Wikipedia. Neither is a truth verdict.

Returns a unique receipt ID, clean page text, citation-ready section offsets and hashes, title, description, canonical URL, published/modified dates when available, HTTP freshness headers, redirect chain, word count, SHA-256 content hash, source URL and retrieval timestamp.
When active, FreshFact prepares and validates the complete deliverable before requesting x402 payment. Invalid or unusable sources are rejected without requesting payment.

## Discovery
${baseUrl}/openapi.json
${baseUrl}/.well-known/x402-catalog.json
`
    );
  });

  app.get("/.well-known/x402-catalog.json", (req, res) => {
    const baseUrl = `${req.protocol}://${req.get("host")}`;

    const catalog = {
      name: "FreshFact",
      version: "1.0.0",
      status: evidenceEnabled ? "active" : "paused",
      purchasable: evidenceEnabled,
      statusMessage: evidenceEnabled ? productStatus : "Paid routes are paused for output quality review and return HTTP 503 before payment.",
      description:
        "Public URL in, audit-ready evidence receipt out: exact normalized text, citation offsets and hashes, source provenance, retrieval time and integrity data.",
      paymentProtocol: "x402",
      network: "eip155:8453",
      asset: "USDC",
      resources: [],
      plannedResources: [
        {
          method: "GET",
          url: `${baseUrl}/api/evidence`,
          price: "$0.01",
          input: {
            url:
              "Required public HTTP/HTTPS URL",
            maxChars:
              "Optional maximum extracted text characters, 1000-50000",
          },
          output: [
            "complete response prepared before payment",
            "unique evidence receipt ID and schema version",
            "citation offsets and per-section hashes",
            "final source URL",
            "HTTP status and content type",
            "title and description",
            "canonical URL",
            "published and modified timestamps when present",
            "clean text",
            "word count",
            "SHA-256 content hash",
            "ETag and Last-Modified freshness signals",
            "redirect chain",
            "retrieval timestamp",
          ],
        },
        { method: "POST", url: `${baseUrl}/api/verify`, price: "$0.02", input: { claim: "Required claim", urls: "1 to 3 public URLs" }, output: ["source passages", "retrieval timestamp", "content hash", "lexical assessment"] },
        { method: "POST", url: `${baseUrl}/api/research`, price: "$0.02", input: { query: "Required query; English Wikipedia only" }, output: ["up to three article sources", "related passages", "retrieval timestamps", "content hashes"] },
      ],
      docs: `${baseUrl}/openapi.json`,
      llms: `${baseUrl}/llms.txt`,
    };
    if (evidenceEnabled) catalog.resources = catalog.plannedResources.splice(0, productsEnabled ? 3 : 1);
    res.json(catalog);
  });

  // Compatibility discovery document consumed by x402scan and other crawlers.
  app.get("/.well-known/x402", (req, res) => {
    const baseUrl = `${req.protocol}://${req.get("host")}`;
    res.json({
      version: 1,
      status: evidenceEnabled ? "active" : "paused",
      purchasable: evidenceEnabled,
      statusMessage: evidenceEnabled ? productStatus : "Paid routes are paused for output quality review and return HTTP 503 before payment.",
      resources: evidenceEnabled ? [`${baseUrl}/api/evidence?url=https%3A%2F%2Fen.wikipedia.org%2Fwiki%2FKilowatt-hour`, ...(productsEnabled ? [`${baseUrl}/api/verify`, `${baseUrl}/api/research`] : [])] : [],
    });
  });

  app.get("/openapi.json", (req, res) => {
    const baseUrl = `${req.protocol}://${req.get("host")}`;

    const document = {
      openapi: "3.1.0",
      info: {
        title: "FreshFact Evidence API",
        version: "1.0.0",
        description:
          evidenceEnabled ? "FreshFact creates audit-ready public web evidence receipts with exact normalized text, citation offsets, provenance and integrity data for $0.01 USDC on Base. Output is delivered after payment settlement." : "Pay-per-request fresh web evidence over x402. Purchases are currently paused for output quality review; paid routes return HTTP 503 before payment.",
      },
      "x-service-status": evidenceEnabled ? "active" : "paused",
      servers: [{ url: baseUrl }],
      components: {
        securitySchemes: {
          x402Payment: {
            type: "apiKey",
            in: "header",
            name: "PAYMENT-SIGNATURE",
            description: "x402 v2 payment payload; obtain requirements from an unpaid HTTP 402 response.",
          },
        },
      },
      paths: {
        "/api/evidence": {
          get: {
            summary:
              "Create an audit-ready evidence receipt for a public web page",
            description: "The complete deliverable is prepared and validated before x402 payment is requested. Invalid, unavailable, or unusable sources are rejected without payment.",
            security: [{ x402Payment: [] }],
            "x-payment-info": {
              protocols: ["x402"],
              price: { mode: "fixed", currency: "USD", amount: "0.01" },
              network: "eip155:8453",
              asset: "USDC",
            },
            parameters: [
              {
                name: "url",
                in: "query",
                required: true,
                schema: { type: "string", format: "uri" },
                description: "Public HTTP or HTTPS URL to retrieve.",
              },
              {
                name: "maxChars",
                in: "query",
                required: false,
                schema: { type: "integer", minimum: 1000, maximum: 50000, default: 30000 },
                description: "Maximum extracted text characters.",
              },
            ],
            responses: {
              "200": {
                description:
                  "Evidence receipt with exact normalized text, citation offsets, provenance and integrity hashes",
              },
              "400": {
                description:
                  "Invalid or unsafe URL",
              },
              "402": {
                description:
                  "Deliverable prepared successfully; payment required via x402",
              },
              "413": {
                description:
                  "Source content too large",
              },
              "415": {
                description:
                  "Unsupported source content type",
              },
              "422": {
                description:
                  "Source contained no usable deliverable; no payment requested",
              },
              "502": {
                description:
                  "Unable to retrieve source",
              },
              "503": {
                description:
                  "Product paused before payment",
              },
            },
          },
        },
        "/api/verify": {
          post: {
            summary: "Find passages related to a claim in supplied source URLs",
            description: "Lexical matches do not establish whether a claim is true or supported; inspect the cited passage.",
            security: [{ x402Payment: [] }],
            "x-payment-info": { protocols: ["x402"], price: { mode: "fixed", currency: "USD", amount: "0.02" }, network: "eip155:8453", asset: "USDC" },
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: {
              claim: { type: "string", minLength: 8, maxLength: 300 },
              urls: { type: "array", minItems: 1, maxItems: 3, items: { type: "string", format: "uri" } },
            }, required: ["claim", "urls"] } } } },
            responses: { "200": { description: "Source evidence and related passages" }, "400": { description: "Invalid input; no payment requested" }, "402": { description: "Deliverable prepared successfully; payment required via x402" }, "422": { description: "No relevant passages; no payment requested" }, "502": { description: "Source unavailable; no payment requested" }, "503": { description: "Product paused or preflight busy before payment" } },
          },
        },
        "/api/research": {
          post: {
            summary: "Search English Wikipedia and retrieve up to three source pages",
            description: "Coverage is limited to English Wikipedia. Results are not a live-web search or a truth verdict.",
            security: [{ x402Payment: [] }],
            "x-payment-info": { protocols: ["x402"], price: { mode: "fixed", currency: "USD", amount: "0.02" }, network: "eip155:8453", asset: "USDC" },
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: {
              query: { type: "string", minLength: 3, maxLength: 300 },
            }, required: ["query"] } } } },
            responses: { "200": { description: "Wikipedia results with related passages" }, "400": { description: "Invalid input; no payment requested" }, "402": { description: "Deliverable prepared successfully; payment required via x402" }, "422": { description: "No usable matching research; no payment requested" }, "502": { description: "Search or source unavailable; no payment requested" }, "503": { description: "Product paused or preflight busy before payment" } },
          },
        },
      },
    };
    if (!productsEnabled) {
      delete document.paths["/api/verify"];
      delete document.paths["/api/research"];
    }
    if (credits.available) {
      document.components.securitySchemes.freshfactCredits = { type: "apiKey", in: "header", name: "X-FreshFact-Key",
        description: "Prepaid credit key from /credits. Also provide an Idempotency-Key unique to this operation; reuse only for retries of identical input." };
      for (const [path, methods] of Object.entries(document.paths)) {
        for (const operation of Object.values(methods)) {
          operation.security.push({ freshfactCredits: [] });
          operation["x-credit-cost"] = path === "/api/evidence" ? 1 : 2;
          operation.parameters = [...(operation.parameters || []), { name: "Idempotency-Key", in: "header", required: false,
            description: "Required with credits: 16–80 letters, numbers, hyphens or underscores. Retrying identical input with the same ID returns the saved result without another debit.", schema: { type: "string", minLength: 16, maxLength: 80 } }];
        }
      }
      document["x-prepaid-credits"] = { checkout: "/credits", config: "/api/credits/config", balance: "/api/credits/balance", packs: [{ credits: 200, usd: "5.00" }, { credits: 500, usd: "10.00" }] };
    }
    res.json(document);
  });

  // Probing agents read the 402 body before paying. The PAYMENT-REQUIRED
  // header remains authoritative for x402 clients and is not modified here;
  // this only adds a readable quote alongside it, and only when the payment
  // middleware has produced an empty body.
  const PAYMENT_QUOTE = {
    error: "PAYMENT_REQUIRED",
    message:
      "This endpoint is paid per request via x402. Retry with a PAYMENT-SIGNATURE header carrying proof of payment.",
    currency: "USDC",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    network: "eip155:8453",
    paymentHeader: "PAYMENT-SIGNATURE",
    ...(credits.available ? { prepaidCredits: { checkout: "/credits", keyHeader: "X-FreshFact-Key", requestIdHeader: "Idempotency-Key" } } : {}),
    discovery: {
      llms: "/llms.txt",
      openapi: "/openapi.json",
      catalog: "/.well-known/x402-catalog.json",
    },
    products: [
      { method: "GET", path: "/api/evidence", price: "0.01" },
      ...(productsEnabled ? [{method:"POST",path:"/api/verify",price:"0.02"},{method:"POST",path:"/api/research",price:"0.02"}] : []),
    ],
  };

  app.use((req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (payload) => {
      const isEmptyObject =
        payload &&
        typeof payload === "object" &&
        !Array.isArray(payload) &&
        Object.keys(payload).length === 0;
      if (res.statusCode === 402 && isEmptyObject) {
        let rejectionReason = null;
        try {
          const header = res.getHeader("PAYMENT-REQUIRED");
          const quote = JSON.parse(Buffer.from(String(header), "base64").toString("utf8"));
          if (typeof quote.error === "string" && /^[a-zA-Z0-9_ .:-]{1,160}$/.test(quote.error)) rejectionReason = quote.error;
        } catch { /* The original payment challenge remains authoritative. */ }
        if (req.get("PAYMENT-SIGNATURE") || req.get("X-PAYMENT")) {
          console.log(JSON.stringify({ type: "payment_rejected", requestId: req.telemetryRequestId, path: req.path, reason: rejectionReason || "unspecified", at: new Date().toISOString() }));
        }
        return originalJson({ ...PAYMENT_QUOTE, ...(rejectionReason ? { paymentError: rejectionReason } : {}) });
      }
      return originalJson(payload);
    };
    next();
  });

  // Pause all paid products until their delivered output passes a buyer task
  // review. This runs before x402 verification or settlement.
  app.use((req, res, next) => {
    if (PAID_PATHS.has(req.path)) {
      res.set("Cache-Control", "private, no-store");
      res.set("Referrer-Policy", "no-referrer");
      res.set("X-Robots-Tag", "noindex, nofollow");
      const routeIsEnabled = req.path === "/api/evidence" ? evidenceEnabled : productsEnabled;
      if (routeIsEnabled && !methodIsAllowed(req)) {
        const requiredMethod = methodRequirement(req.path);
        res.set("Allow", `${requiredMethod}, OPTIONS`);
        return res.status(405).json({
          error: "METHOD_NOT_ALLOWED",
          message: requiredMethod === "POST"
            ? "Use POST with a JSON request body and an x402 payment client."
            : "Use GET with URL query parameters and an x402 payment client.",
        });
      }
      req.privateDeliveryTest = isPrivateDeliveryTest(req);
      if (req.privateDeliveryTest || isPublicEvidenceRequest(req) || (productsEnabled && req.method === "POST" && ["/api/verify", "/api/research"].includes(req.path))) return next();
      return res.status(503).json({
        error: "PRODUCT_PAUSED",
        message: "FreshFact paid products are unavailable during a quality review.",
      });
    }
    next();
  });

  // When products are re-enabled, build the exact deliverable before x402
  // verification or settlement. A successful unpaid probe and its paid retry
  // share the short-lived prepared response, so handlers perform no network
  // retrieval after payment.
  app.use(createPreflightGate({
    paidPaths: PAID_PATHS,
    prepare: preparePaidResponse,
  }));
  // Debit and save the prepared result together; credit requests do not settle USDC.
  app.use(credits.deliver);

  // The private test uses the actual Evidence deliverable and payment scheme,
  // without publishing its access URL through Bazaar discovery.
  const privateTestRoute = { ...routes["GET /api/evidence"] };
  delete privateTestRoute.extensions;
  const privateTestPayment = paymentMiddleware(
    { "GET /api/evidence": privateTestRoute }, resourceServer,
  );
  const publicPayment = paymentMiddleware(
    productsEnabled ? routes : { "GET /api/evidence": routes["GET /api/evidence"] }, resourceServer,
  );
  app.use((req, res, next) => {
    return (req.privateDeliveryTest ? privateTestPayment : publicPayment)(req, res, next);
  });

  async function readEvidencePage(url) {
    const fetched = await fetchPublicText(url);
    if (!fetched.response.ok) throw new Error("SOURCE_HTTP_ERROR");
    const $ = load(fetched.body);
    const title = $("title").first().text().trim() || null;
    $("script,style,noscript,svg,canvas,template").remove();
    const extracted = extractReadableText($, MAX_CHARS);
    if (!extracted.usable) throw new Error("EMPTY_SOURCE");
    const text = extracted.text;
    return { finalUrl: fetched.finalUrl, retrievedAt: new Date().toISOString(), title, text };
  }

  async function preparePaidResponse(req) {
    if (req.path === "/api/evidence" && req.method === "GET") {
      return prepareEvidenceResponse(req);
    }
    if (req.path === "/api/verify" && req.method === "POST") {
      return prepareVerifyResponse(req);
    }
    if (req.path === "/api/research" && req.method === "POST") {
      return prepareResearchResponse(req);
    }
    throw new PreflightError(405, "METHOD_NOT_ALLOWED", "This method is not available; no payment was requested.");
  }

  const { prepareVerifyResponse, prepareResearchResponse } = createProductPreparers({ readEvidencePage, searchWikipedia });

  app.post(["/api/verify", "/api/research"], (req, res) => sendDelivery(res, req.preparedResponse));

  async function prepareEvidenceResponse(req) {
    const requestedUrl =
      typeof req.query.url === "string"
        ? req.query.url.trim()
        : "";

    const requestedMaxChars =
      Number.parseInt(req.query.maxChars, 10);

    const maxChars =
      Number.isFinite(requestedMaxChars)
        ? Math.min(
            MAX_CHARS,
            Math.max(1000, requestedMaxChars)
          )
        : DEFAULT_MAX_CHARS;

    if (!requestedUrl) {
      throw new PreflightError(400, "MISSING_URL",
        "Provide a public URL with ?url=https%3A%2F%2Fexample.com; no payment was requested.");
    }

    try {
      await assertPublicUrl(requestedUrl);

      const fetched =
        await fetchPublicText(requestedUrl);

      const {
        response,
        body,
        finalUrl,
        redirectChain,
        fetchMs,
        bytes,
        contentType,
      } = fetched;

      if (!response.ok) {
        throw new PreflightError(502, "SOURCE_HTTP_ERROR",
          "The source returned an error instead of a usable page; no payment was requested.",
          { sourceHttpStatus: response.status });
      }

      const $ = load(body);

      const title =
        $("title").first().text().trim() ||
        firstNonEmpty([
          $('meta[property="og:title"]').attr("content"),
          $('meta[name="twitter:title"]').attr("content"),
        ]);

      const description = firstNonEmpty([
        $('meta[name="description"]').attr("content"),
        $('meta[property="og:description"]').attr("content"),
      ]);

      const canonicalUrl = firstNonEmpty([
        $('link[rel="canonical"]').attr("href"),
      ]);

      const published =
        toIsoOrNull(
          firstNonEmpty([
            $('meta[property="article:published_time"]').attr("content"),
            $("time[datetime]").first().attr("datetime"),
          ])
        );

      const modified =
        toIsoOrNull(
          firstNonEmpty([
            $('meta[property="article:modified_time"]').attr("content"),
          ])
        );

      $("script,style,noscript,svg,canvas,template").remove();

      const { text, sections, truncated, usable } = extractReadableText($, maxChars);
      if (!usable) {
        throw new PreflightError(422, "EMPTY_SOURCE",
          "The source returned no usable text; no payment was requested.");
      }

      const wordCount =
        text ? text.split(/\s+/).filter(Boolean).length : 0;
      const freshness = sourceFreshness(response.headers);
      const contentHash = crypto
        .createHash("sha256")
        .update(text, "utf8")
        .digest("hex");
      const receipt = createEvidenceReceipt({
        requestedUrl,
        finalUrl,
        retrievedAt: freshness.retrievedAt,
        contentHash,
        text,
        sections,
        truncated,
      });

      return {
        service: "FreshFact Evidence",
        version: "1.0.0",
        receipt,
        source: {
          requestedUrl,
          finalUrl,
          httpStatus: response.status,
          contentType,
          redirectChain,
        },
        freshness,
        integrity: {
          algorithm: "sha256",
          contentHash,
        },
        page: {
          title,
          description,
          canonicalUrl,
          published,
          modified,
        },
        data: {
          text,
          sections,
          wordCount,
          bytesReceived: bytes,
          fetchMs,
          truncated,
        },
      };
    } catch (error) {
      if (error instanceof PreflightError) throw error;
      const code = error.message;

      if (
        code === "INVALID_URL" ||
        code === "UNSUPPORTED_PROTOCOL" ||
        code === "PRIVATE_TARGET"
      ) {
        throw new PreflightError(400, code,
          "The URL must be a public HTTP or HTTPS address; no payment was requested.");
      }

      if (code === "UNSUPPORTED_CONTENT_TYPE") {
        throw new PreflightError(415, code,
          "FreshFact Evidence currently supports HTML and plain-text sources; no payment was requested.");
      }

      if (code === "CONTENT_TOO_LARGE") {
        throw new PreflightError(413, code,
          "Source content exceeded the 2 MB FreshFact retrieval limit; no payment was requested.");
      }

      throw new PreflightError(502, "SOURCE_UNAVAILABLE",
        "FreshFact could not prepare this source; no payment was requested.");
    }
  }

  app.get("/api/evidence", (req, res) => {
    sendDelivery(res, req.preparedResponse);
  });

  app.listen(port, () => {
    console.log(
      "FreshFact API is running on port " +
        port
    );
    // Optional operator-managed social integration runs outside the API path.
    // Its failures must never prevent FreshFact from serving paid products.
    require('./moltbookIntegration').runMoltbookJob().catch(() => {});
  });
}

start().catch((error) => {
  console.error(
    "FreshFact failed to start:",
    error
  );

  process.exit(1);
});

