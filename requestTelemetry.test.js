const test = require("node:test");
const assert = require("node:assert/strict");
const { createRequestTelemetry } = require("./requestTelemetry");

function request(overrides = {}) {
  const headers = { "User-Agent": "ExampleAgent/1.0", Referer: "https://example.com/private?token=secret" };
  return { ip: "203.0.113.9", method: "POST", path: "/api/research", query: {}, body: {}, get: (key) => headers[key], ...overrides };
}

test("repeat caller grouping rotates daily and separates callers", () => {
  let date = new Date("2026-12-05T03:00:00Z");
  const telemetry = createRequestTelemetry({ secret: "test-only", now: () => date });
  const first = telemetry(request());
  assert.equal(first.callerFingerprint, telemetry(request()).callerFingerprint);
  assert.notEqual(first.callerFingerprint, telemetry(request({ ip: "203.0.113.10" })).callerFingerprint);
  date = new Date("2026-12-06T03:00:00Z");
  assert.notEqual(first.callerFingerprint, telemetry(request()).callerFingerprint);
});

test("logs input shape without queries, URLs, IPs, payment headers or user agent text", () => {
  const telemetry = createRequestTelemetry();
  const req = request({ body: { query: "private research text" } });
  const result = telemetry(req);
  assert.equal(result.inputShape.hasQuery, true);
  assert.equal(result.inputShape.emptyPost, false);
  assert.equal(result.referrerOrigin, "https://example.com");
  const serialized = JSON.stringify(result);
  for (const value of [req.ip, "private research text", "token=secret", "ExampleAgent/1.0"]) assert.equal(serialized.includes(value), false);
  assert.equal(telemetry(request()).inputShape.emptyPost, true);
  assert.equal(telemetry(request({ path: "/llms.txt" })).inputShape, undefined);
});

test("internal labels remain explicitly untrusted and absent headers are safe", () => {
  const telemetry = createRequestTelemetry();
  assert.equal(telemetry(request({ get: () => undefined })).clientFamily, "unspecified");
  assert.equal(telemetry(request({ get: (key) => key === "X-FreshFact-Traffic" ? "internal-check" : undefined })).trafficLabel, "self-reported-internal-check");
});
