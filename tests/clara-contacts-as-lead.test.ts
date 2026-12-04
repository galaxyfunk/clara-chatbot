import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {lifecycleStageForUpsert, upsertHubSpotContact, DEFAULT_LIFECYCLE_STAGE} from '../src/lib/integrations/hubspot';
import {notifyAskClaraLead} from '../src/lib/integrations/ce-lead';

test('default lifecycle for a new contact is Lead, not MQL or SQL', () => {
  assert.equal(DEFAULT_LIFECYCLE_STAGE, 'lead');
  assert.equal(lifecycleStageForUpsert(null), 'lead');
  assert.equal(lifecycleStageForUpsert(null, 'lead'), 'lead');
});

test('existing contacts keep their stage, including SQL, MQL, Opportunity and Customer', () => {
  for (const stage of [
    'lead',
    'marketingqualifiedlead',
    'salesqualifiedlead',
    'opportunity',
    'customer',
    'evangelist',
    'other',
    '',
  ]) {
    assert.equal(lifecycleStageForUpsert(stage, 'lead'), undefined, `should omit lifecycle for existing stage ${JSON.stringify(stage)}`);
  }
});

test('requested stage is never written over an existing contact, even if it looks like an upgrade', () => {
  assert.equal(lifecycleStageForUpsert('lead', 'salesqualifiedlead'), undefined);
  assert.equal(lifecycleStageForUpsert('marketingqualifiedlead', 'salesqualifiedlead'), undefined);
});

function installFetchMock(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const original = globalThis.fetch;
  const calls: Array<{url: string; method: string; body: unknown}> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({url, method, body});
    return handler(url, init);
  }) as typeof fetch;
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

test('upsert sends lifecyclestage lead when HubSpot has no contact yet', async () => {
  const mock = installFetchMock(async (url, init) => {
    if ((init?.method || 'GET').toUpperCase() === 'GET') {
      return new Response('', {status: 404});
    }
    return new Response(JSON.stringify({results: [{id: '42'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    const result = await upsertHubSpotContact({email: 'new.booker@example.com', lifecyclestage: 'lead'}, 'test-key');
    assert.equal(result.success, true);
    assert.equal(result.contactId, '42');
    const upsert = mock.calls.find((c) => c.url.includes('batch/upsert'));
    assert.ok(upsert, 'expected a batch upsert call');
    const properties = (upsert!.body as {inputs: Array<{properties: Record<string, string>}>}).inputs[0].properties;
    assert.equal(properties.lifecyclestage, 'lead');
  } finally {
    mock.restore();
  }
});

test('upsert default is Lead when the caller omits lifecyclestage for a new contact', async () => {
  const mock = installFetchMock(async (url, init) => {
    if ((init?.method || 'GET').toUpperCase() === 'GET') {
      return new Response('', {status: 404});
    }
    return new Response(JSON.stringify({results: [{id: '7'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    await upsertHubSpotContact({email: 'new.chat@example.com'}, 'test-key');
    const upsert = mock.calls.find((c) => c.url.includes('batch/upsert'));
    const properties = (upsert!.body as {inputs: Array<{properties: Record<string, string>}>}).inputs[0].properties;
    assert.equal(properties.lifecyclestage, 'lead');
  } finally {
    mock.restore();
  }
});

test('re-booker upsert omits lifecyclestage so an existing SQL is not overwritten', async () => {
  const mock = installFetchMock(async (url, init) => {
    if ((init?.method || 'GET').toUpperCase() === 'GET') {
      return new Response(JSON.stringify({
        id: '99',
        properties: {lifecyclestage: 'salesqualifiedlead'},
      }), {status: 200, headers: {'Content-Type': 'application/json'}});
    }
    return new Response(JSON.stringify({results: [{id: '99'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    const result = await upsertHubSpotContact({
      email: 'existing.sql@example.com',
      lifecyclestage: 'lead',
      clara_chat_summary: 'Booked a call',
    }, 'test-key');
    assert.equal(result.success, true);
    const upsert = mock.calls.find((c) => c.url.includes('batch/upsert'));
    const properties = (upsert!.body as {inputs: Array<{properties: Record<string, string>}>}).inputs[0].properties;
    assert.ok(!('lifecyclestage' in properties), `did not expect lifecycle on re-booker upsert, got ${JSON.stringify(properties)}`);
    assert.equal(properties.clara_chat_summary, 'Booked a call');
  } finally {
    mock.restore();
  }
});

test('if the existing-contact lookup fails, upsert omits lifecycle rather than downgrading', async () => {
  const mock = installFetchMock(async (url, init) => {
    if ((init?.method || 'GET').toUpperCase() === 'GET') {
      return new Response('unavailable', {status: 500});
    }
    return new Response(JSON.stringify({results: [{id: '1'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    await upsertHubSpotContact({email: 'unknown@example.com', lifecyclestage: 'lead'}, 'test-key');
    const upsert = mock.calls.find((c) => c.url.includes('batch/upsert'));
    const properties = (upsert!.body as {inputs: Array<{properties: Record<string, string>}>}).inputs[0].properties;
    assert.ok(!('lifecyclestage' in properties));
  } finally {
    mock.restore();
  }
});

test('calendly booking path no longer writes SQL and the log no longer says upgraded to SQL', () => {
  const source = readFileSync('src/lib/integrations/calendly.ts', 'utf8');
  assert.ok(!source.includes('salesqualifiedlead'));
  assert.ok(!source.includes('upgraded to SQL'));
  assert.match(source, /lifecyclestage:\s*'lead'/);
  assert.match(source, /HubSpot contact saved/);
});

test('chat engine and hubspot default no longer write MQL', () => {
  const engine = readFileSync('src/lib/chat/engine.ts', 'utf8');
  const hubspot = readFileSync('src/lib/integrations/hubspot.ts', 'utf8');
  assert.ok(!engine.includes('marketingqualifiedlead'));
  assert.ok(!engine.includes('salesqualifiedlead'));
  assert.match(engine, /lifecyclestage:\s*'lead'/);
  assert.ok(!hubspot.includes("?? 'marketingqualifiedlead'"));
  assert.match(hubspot, /DEFAULT_LIFECYCLE_STAGE = 'lead'/);
});

test('Slack lead alert payload does not include or depend on lifecycle stage', async () => {
  const ceLead = readFileSync('src/lib/integrations/ce-lead.ts', 'utf8');
  const engine = readFileSync('src/lib/chat/engine.ts', 'utf8');
  assert.ok(!ceLead.includes('lifecyclestage'));
  assert.ok(!ceLead.includes('salesqualifiedlead'));
  assert.ok(!ceLead.includes('marketingqualifiedlead'));
  // fireAskClaraLead still calls notifyAskClaraLead with email and session fields only
  assert.match(engine, /return await notifyAskClaraLead\(/);
  assert.ok(!/notifyAskClaraLead\([\s\S]*lifecyclestage/.test(engine));

  const mock = installFetchMock(async () => {
    return new Response(JSON.stringify({ok: true}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    const ok = await notifyAskClaraLead({
      email: 'matthew+test-clara1@cloudemployee.io',
      firstName: 'Matthew',
      sourcePage: '/',
      claraSummary: 'Test booking brief',
      claraSessionToken: 'token',
    });
    assert.equal(ok, true);
    assert.equal(mock.calls.length, 1);
    const body = mock.calls[0].body as Record<string, unknown>;
    assert.equal(body.gateway, 'ask_clara');
    assert.equal(body.email, 'matthew+test-clara1@cloudemployee.io');
    assert.ok(!('lifecyclestage' in body));
  } finally {
    mock.restore();
  }
});
