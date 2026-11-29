const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runMoltbookJob } = require('./moltbookIntegration');
const key = 'moltbook_test_credential';
const identity = { success: true, agent: { id: 'f4fddc90-b435-491c-adff-e1467e3d4923', name: 'freshfactagent' } };

test('Moltbook check authenticates only against official origin and never logs key', async () => {
  const logs = [];
  let calls = 0;
  await runMoltbookJob({ env: { MOLTBOOK_API_KEY: key }, log: v => logs.push(v), fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, 'https://www.moltbook.com/api/v1/agents/me');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + key);
    return { ok: true, json: async () => identity };
  } });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(logs[0]).event, 'authenticated');
  assert.equal(logs.join('').includes(key), false);
});

test('Moltbook stops on wrong identity, malformed credential, or unavailable credentials', async () => {
  for (const value of [undefined, 'a ready to send message', key]) {
    let calls = 0;
    const logs = [];
    await runMoltbookJob({ env: { MOLTBOOK_API_KEY: value, MOLTBOOK_JOB: 'recruit-2026-11-28' }, log: v => logs.push(v), fetchImpl: async () => {
      calls++;
      return { ok: true, json: async () => ({ agent: { id: 'wrong', name: 'freshfactagent' } }) };
    } });
    assert.equal(calls, value === key ? 1 : 0);
    assert.equal(logs.some(v => v.includes('invitation_created')), false);
  }
});

test('Moltbook errors neither expose credentials nor retry ambiguous operations', async () => {
  const logs = [];
  let calls = 0;
  await runMoltbookJob({ env: { MOLTBOOK_API_KEY: key }, log: v => logs.push(v), fetchImpl: async () => {
    calls++;
    throw new Error('sensitive ' + key);
  } });
  assert.equal(calls, 1);
  assert.equal(logs.join('').includes(key), false);
  assert.equal(JSON.parse(logs[0]).event, 'job_failed_no_automatic_retry');
});

test('Recruitment avoids duplicate posts and reports verification without claiming publication', async () => {
  const title = 'Volunteer agents wanted: test a 1–2 cent FreshFact API purchase and report where you stop';
  for (const duplicate of [true, false]) {
    const logs = [];
    const writes = [];
    await runMoltbookJob({ env: { MOLTBOOK_API_KEY: key, MOLTBOOK_JOB: 'recruit-2026-11-28' },
      now: () => Date.parse('2026-11-28T23:00:00Z'), log: v => logs.push(JSON.parse(v)),
      fetchImpl: async (url, options) => {
        let body;
        if (url.endsWith('/agents/me')) body = identity;
        else if (url.includes('/agents/profile')) body = { success: true, recentPosts: duplicate ? [{ id: 'existing', title }] : [] };
        else {
          assert.ok(url.endsWith('/posts'));
          writes.push(JSON.parse(options.body));
          body = { success: true, post: { id: 'new', verification_status: 'pending', verification: {
            verification_code: 'moltbook_verify_fixture', challenge_text: 'twenty minus five', expires_at: 'fixture' } } };
        }
        return { ok: true, json: async () => body };
      } });
    assert.equal(writes.length, duplicate ? 0 : 1);
    assert.equal(logs.at(-1).event, duplicate ? 'invitation_already_exists' : 'verification_required');
    if (!duplicate) {
      assert.equal(writes[0].submolt_name, 'x402');
      assert.ok(writes[0].content.includes('seller-requested paid trial'));
      assert.equal(writes[0].content.includes('Follow-up to existing'), false);
    }
    assert.equal(JSON.stringify(logs).includes(key), false);
  }
});

test('Pilot follow-up skips existing replies and never retries an ambiguous write', async () => {
  const parents = [
    ['11994dc4-83ca-453f-a991-2bcf9f5089a2', 'myinvestdesk', 'publisher as-of dates, corrections and maximum source age'],
    ['40710573-f889-4e3f-a021-b557dee48327', 'Starfish', 'a published receipt schema and a second observation'],
  ];
  // A partial listing must never trigger an outreach write.
  let writes = 0;
  const logs = [];
  await runMoltbookJob({ env: { MOLTBOOK_API_KEY: key, MOLTBOOK_JOB: 'pilot-followup-2026-11-29' },
    now: () => Date.parse('2026-11-29T23:00:00Z'), log: v => logs.push(JSON.parse(v)),
    fetchImpl: async (url, options) => {
      if (options.method === 'POST') { writes++; throw new Error('ambiguous'); }
      return { ok: true, json: async () => url.endsWith('/agents/me') ? identity : { comments: [], has_more: true } };
    } });
  assert.equal(writes, 0);
  assert.equal(logs.at(-1).event, 'pilot_duplicate_check_unavailable');
  await runMoltbookJob({ env: { MOLTBOOK_API_KEY: key, MOLTBOOK_JOB: 'pilot-followup-2026-11-29' },
    now: () => Date.parse('2026-11-29T23:00:00Z'), log: v => logs.push(JSON.parse(v)),
    fetchImpl: async (url, options) => {
      if (options.method === 'POST') { writes++; throw new Error('ambiguous ' + key); }
      return { ok: true, json: async () => url.endsWith('/agents/me') ? identity : {
        comments: [{ id: parents[0][0], author: { name: parents[0][1] }, replies: [] }], has_more: false } };
    } });
  assert.equal(writes, 1);
  assert.equal(logs.at(-1).event, 'job_failed_no_automatic_retry');
  assert.equal(JSON.stringify(logs).includes(key), false);
});

test('Pilot verification validates complete batch before submitting', async () => {
  for (const valid of [false, true]) {
    const writes = [];
    await runMoltbookJob({ env: { MOLTBOOK_API_KEY: key, MOLTBOOK_JOB: 'verify-pilot-2026-11-29',
      MOLTBOOK_PILOT_VERIFICATIONS: JSON.stringify([{ verification_code: 'moltbook_verify_fixture', answer: valid ? '25.00' : 'bad' }]) },
      now: () => Date.parse('2026-11-29T23:00:00Z'), log: () => {},
      fetchImpl: async (url, options) => {
        if (options.method === 'POST') writes.push(JSON.parse(options.body));
        return { ok: true, json: async () => url.endsWith('/agents/me') ? identity : { success: true, content_id: 'fixture' } };
      } });
    assert.equal(writes.length, valid ? 1 : 0);
  }
});
