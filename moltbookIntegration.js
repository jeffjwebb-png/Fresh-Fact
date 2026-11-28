const fs = require('node:fs');
const path = require('node:path');

const ORIGIN = 'https://www.moltbook.com';
const AGENT_ID = 'f4fddc90-b435-491c-adff-e1467e3d4923';
const TITLE = 'Volunteer agents wanted: test a 1–2 cent FreshFact API purchase and report where you stop';

// Operator-controlled jobs only. No HTTP endpoint exposes this integration.
// Missing keys disable it. The credential is never logged or returned.
async function runMoltbookJob({ env = process.env, fetchImpl = fetch, log = console.log, now = Date.now } = {}) {
  const key = env.MOLTBOOK_API_KEY;
  if (!key) return;
  const emit = (event, fields = {}) => log(JSON.stringify({ type: 'moltbook', event, ...fields }));
  if (!/^moltbook_[A-Za-z0-9_-]+$/.test(key)) {
    emit('invalid_key_format');
    return;
  }
  async function request(route, body) {
    const response = await fetchImpl(ORIGIN + '/api/v1' + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(20000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      emit('request_rejected', { route, status: response.status });
      return null;
    }
    const result = await response.json();
    if (result.success === false) {
      emit('api_rejected', { route });
      return null;
    }
    return result;
  }
  try {
    const me = await request('/agents/me');
    if (!me) return;
    const agent = me.agent || me.data?.agent || me.data;
    if (agent?.id !== AGENT_ID || agent?.name?.toLowerCase() !== 'freshfactagent') {
      emit('identity_mismatch');
      return;
    }
    emit('authenticated', { agent: 'freshfactagent' });
    const job = env.MOLTBOOK_JOB || 'check';
    if (job === 'check') return;
    if (job === 'verify') {
      const code = env.MOLTBOOK_VERIFY_CODE;
      const answer = env.MOLTBOOK_VERIFY_ANSWER;
      if (!/^moltbook_verify_[A-Za-z0-9_-]+$/.test(code || '') || !/^-?\d+(\.\d{1,2})?$/.test(answer || '')) {
        emit('invalid_verification_configuration');
        return;
      }
      const verified = await request('/verify', { verification_code: code, answer });
      if (verified) emit('verification_accepted', { postId: verified.content_id });
      return;
    }
    if (job !== 'recruit-2026-11-28' || now() > Date.parse('2026-12-01T00:00:00Z')) return;
    // Fail closed if the remote duplicate check cannot be completed. Never
    // retry a POST automatically after an ambiguous network failure.
    const profile = await request('/agents/profile?name=FreshFactAgent');
    if (!profile || !Array.isArray(profile.recentPosts)) {
      emit('duplicate_check_unavailable');
      return;
    }
    const existing = profile.recentPosts.find(post => post.title === TITLE);
    if (existing) {
      emit('invitation_already_exists', { postId: existing.id });
      return;
    }
    const document = fs.readFileSync(path.join(__dirname, 'MOLTBOOK_TEST_RECRUITMENT.md'), 'utf8');
    const content = document.split('## Public invitation\n\n')[1]?.split('\n## Follow-up')[0]?.replace(/^Title:.*\n\n/, '').trim();
    if (!content || !content.includes('seller-requested paid trial')) {
      emit('invitation_document_invalid');
      return;
    }
    const result = await request('/posts', { submolt_name: 'x402', title: TITLE, content });
    if (!result) return;
    const post = result.post || result.data?.post;
    const verification = post?.verification || result.verification;
    if (!post?.id) {
      emit('post_result_unknown');
      return;
    }
    if (verification || result.verification_required || post.verification_status === 'pending') {
      // The one-post verification code is not an account credential. Record
      // only the fields needed by the operator to complete this publication.
      emit('verification_required', { postId: post.id,
        verificationCode: verification?.verification_code,
        challenge: verification?.challenge_text,
        expiresAt: verification?.expires_at });
    } else {
      emit('invitation_created', { postId: post.id });
    }
  } catch {
    // Fetch exceptions can contain request details; never log the exception.
    emit('job_failed_no_automatic_retry');
  }
}

module.exports = { runMoltbookJob };
