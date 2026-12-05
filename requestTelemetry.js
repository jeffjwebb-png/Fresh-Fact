const crypto = require("node:crypto");

// A process-local secret prevents raw IPs from being recovered from logs.
// Fingerprints rotate daily and on restart; they are not customer identities.
function createRequestTelemetry({ secret = crypto.randomBytes(32), now = () => new Date() } = {}) {
  const epoch = crypto.randomBytes(8).toString("hex");
  return function requestTelemetry(req) {
    const day = now().toISOString().slice(0, 10);
    const fingerprint = (value) => value ? crypto.createHmac("sha256", secret)
      .update(JSON.stringify([day, value])).digest("hex").slice(0, 24) : null;
    const userAgent = String(req.get("User-Agent") || "").slice(0, 512);
    let referrerOrigin = null;
    try { referrerOrigin = new URL(req.get("Referer")).origin; } catch {}
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const paidPath = ["/api/evidence", "/api/verify", "/api/research"].includes(req.path);
    const inputShape = !paidPath ? undefined : {
      hasUrl: typeof req.query?.url === "string" && req.query.url.trim().length > 0,
      hasQuery: typeof body.query === "string" && body.query.trim().length > 0,
      hasClaim: typeof body.claim === "string" && body.claim.trim().length > 0,
      sourceCount: Array.isArray(body.urls) ? Math.min(body.urls.length, 4) : 0,
      emptyPost: req.method === "POST" && Object.keys(body).length === 0,
    };
    return {
      telemetryVersion: 1, fingerprintEpoch: epoch, fingerprintDay: day,
      callerFingerprint: fingerprint([req.ip || "unknown", userAgent]),
      userAgentFingerprint: fingerprint(userAgent),
      clientFamily: !userAgent ? "unspecified" : /FreshFact/i.test(userAgent) ? "freshfact-labelled" : /bot|crawler|spider/i.test(userAgent) ? "bot-labelled" : /Mozilla\//i.test(userAgent) ? "browser-labelled" : "other",
      // Client-supplied labels are hints, never authenticated attribution.
      trafficLabel: req.get("X-FreshFact-Traffic") === "internal-check" ? "self-reported-internal-check" : "unclassified",
      referrerOrigin,
      ...(inputShape ? { inputShape } : {}),
    };
  };
}

module.exports = { createRequestTelemetry };
