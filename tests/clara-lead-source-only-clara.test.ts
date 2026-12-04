import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  bookingCameThroughClara,
  bookingPayloadFromCalendlyWebhook,
  leadSourceForClaraBooking,
} from '../src/lib/integrations/calendly';
import {leadSourceForUpsert, upsertHubSpotContact} from '../src/lib/integrations/hubspot';

test('Clara booking links use utm_source=clara', () => {
  const engine = readFileSync('src/lib/chat/engine.ts', 'utf8');
  assert.match(engine, /searchParams\.set\('utm_source', 'clara'\)/);
  assert.match(engine, /utm_source=clara&utm_medium=chatbot/);
});

test('bookingCameThroughClara is true only for utm_source clara', () => {
  assert.equal(bookingCameThroughClara('clara'), true);
  assert.equal(bookingCameThroughClara('Clara'), true);
  assert.equal(bookingCameThroughClara(' CLARA '), true);
  assert.equal(bookingCameThroughClara('website'), false);
  assert.equal(bookingCameThroughClara('chatbot'), false);
  assert.equal(bookingCameThroughClara('clara-chatbot'), false);
  assert.equal(bookingCameThroughClara(''), false);
  assert.equal(bookingCameThroughClara(undefined), false);
  assert.equal(bookingCameThroughClara(null), false);
});

test('lead_source Clara is set only for Clara bookings', () => {
  assert.equal(leadSourceForClaraBooking('clara'), 'Clara');
  assert.equal(leadSourceForClaraBooking('Clara'), 'Clara');
  assert.equal(leadSourceForClaraBooking('website'), undefined);
  assert.equal(leadSourceForClaraBooking(undefined), undefined);
  assert.equal(leadSourceForClaraBooking(null), undefined);
  assert.equal(leadSourceForClaraBooking(''), undefined);
});

test('webhook parser reads utm_source and utm_content from Calendly tracking', () => {
  const payload = bookingPayloadFromCalendlyWebhook({
    event: 'invitee.created',
    payload: {
      email: 'booker@example.com',
      name: 'Ada Lovelace',
      scheduled_event: {name: 'Discovery Call', start_time: '2026-12-08T10:00:00.000Z'},
      tracking: {utm_source: 'clara', utm_medium: 'chatbot', utm_content: 'session-token'},
    },
  });
  assert.ok(payload);
  assert.equal(payload!.email, 'booker@example.com');
  assert.equal(payload!.name, 'Ada Lovelace');
  assert.equal(payload!.eventName, 'Discovery Call');
  assert.equal(payload!.startTime, '2026-12-08T10:00:00.000Z');
  assert.equal(payload!.sessionToken, 'session-token');
  assert.equal(payload!.utmSource, 'clara');
  assert.equal(leadSourceForClaraBooking(payload!.utmSource), 'Clara');
});

test('webhook parser leaves lead_source unset for website and direct bookings', () => {
  const website = bookingPayloadFromCalendlyWebhook({
    event: 'invitee.created',
    payload: {
      email: 'site@example.com',
      scheduled_event: {name: 'Discovery Call'},
      tracking: {utm_source: 'website'},
    },
  });
  assert.ok(website);
  assert.equal(website!.utmSource, 'website');
  assert.equal(website!.sessionToken, undefined);
  assert.equal(leadSourceForClaraBooking(website!.utmSource), undefined);

  const direct = bookingPayloadFromCalendlyWebhook({
    event: 'invitee.created',
    payload: {
      email: 'direct@example.com',
      scheduled_event: {name: 'Discovery Call'},
    },
  });
  assert.ok(direct);
  assert.equal(direct!.utmSource, undefined);
  assert.equal(leadSourceForClaraBooking(direct!.utmSource), undefined);
  assert.equal(direct!.eventName, 'Discovery Call');
});

test('webhook parser returns null when the invitee has no email', () => {
  assert.equal(bookingPayloadFromCalendlyWebhook({event: 'invitee.created', payload: {}}), null);
});

test('calendly no longer hard-codes lead_source Clara on every booking', () => {
  const source = readFileSync('src/lib/integrations/calendly.ts', 'utf8');
  assert.match(source, /leadSourceForClaraBooking/);
  assert.match(source, /utmSource/);
  // Must not unconditionally assign Clara on the HubSpot payload
  assert.ok(!/lead_source:\s*'Clara'/.test(source));
  assert.ok(!source.includes('Clara Chatbot'));
});

test('leadSourceForUpsert writes a requested source only when none exists', () => {
  assert.equal(leadSourceForUpsert(null, 'Clara'), 'Clara');
  assert.equal(leadSourceForUpsert('', 'Clara'), 'Clara');
  assert.equal(leadSourceForUpsert('   ', 'Website'), 'Website');
  assert.equal(leadSourceForUpsert(null, undefined), undefined);
  assert.equal(leadSourceForUpsert(null, ''), undefined);
  assert.equal(leadSourceForUpsert('Website', 'Clara'), undefined);
  assert.equal(leadSourceForUpsert('Clara', 'Website'), undefined);
  assert.equal(leadSourceForUpsert('Organic', 'Clara'), undefined);
  assert.equal(leadSourceForUpsert(null, 'Clara', true), undefined);
  assert.equal(leadSourceForUpsert('Website', 'Clara', true), undefined);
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

test('new-contact upsert writes lead_source when the caller provides one', async () => {
  const mock = installFetchMock(async (url, init) => {
    if ((init?.method || 'GET').toUpperCase() === 'GET') {
      return new Response('', {status: 404});
    }
    return new Response(JSON.stringify({results: [{id: '11'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    await upsertHubSpotContact({email: 'new.clara@example.com', lead_source: 'Clara', lifecyclestage: 'lead'}, 'test-key');
    const upsert = mock.calls.find((c) => c.url.includes('batch/upsert'));
    const properties = (upsert!.body as {inputs: Array<{properties: Record<string, string>}>}).inputs[0].properties;
    assert.equal(properties.lead_source, 'Clara');
    const lookup = mock.calls.find((c) => c.method === 'GET');
    assert.ok(lookup?.url.includes('lead_source'), 'lookup should request lead_source');
  } finally {
    mock.restore();
  }
});

test('upsert omits lead_source when the caller does not provide one, including no Website default', async () => {
  const mock = installFetchMock(async (url, init) => {
    if ((init?.method || 'GET').toUpperCase() === 'GET') {
      return new Response('', {status: 404});
    }
    return new Response(JSON.stringify({results: [{id: '12'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    await upsertHubSpotContact({email: 'direct.booker@example.com', lifecyclestage: 'lead'}, 'test-key');
    const upsert = mock.calls.find((c) => c.url.includes('batch/upsert'));
    const properties = (upsert!.body as {inputs: Array<{properties: Record<string, string>}>}).inputs[0].properties;
    assert.ok(!('lead_source' in properties), `did not expect a default lead_source, got ${JSON.stringify(properties)}`);
  } finally {
    mock.restore();
  }
});

test('existing lead_source is not overwritten, even when the booking came through Clara', async () => {
  const mock = installFetchMock(async (url, init) => {
    if ((init?.method || 'GET').toUpperCase() === 'GET') {
      return new Response(JSON.stringify({
        id: '13',
        properties: {lifecyclestage: 'lead', lead_source: 'Website'},
      }), {status: 200, headers: {'Content-Type': 'application/json'}});
    }
    return new Response(JSON.stringify({results: [{id: '13'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    await upsertHubSpotContact({
      email: 'existing@example.com',
      lead_source: 'Clara',
      lifecyclestage: 'lead',
    }, 'test-key');
    const upsert = mock.calls.find((c) => c.url.includes('batch/upsert'));
    const properties = (upsert!.body as {inputs: Array<{properties: Record<string, string>}>}).inputs[0].properties;
    assert.ok(!('lead_source' in properties), `did not expect lead_source overwrite, got ${JSON.stringify(properties)}`);
  } finally {
    mock.restore();
  }
});

test('blank existing lead_source can be filled with the requested value', async () => {
  const mock = installFetchMock(async (url, init) => {
    if ((init?.method || 'GET').toUpperCase() === 'GET') {
      return new Response(JSON.stringify({
        id: '14',
        properties: {lifecyclestage: 'lead', lead_source: ''},
      }), {status: 200, headers: {'Content-Type': 'application/json'}});
    }
    return new Response(JSON.stringify({results: [{id: '14'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    await upsertHubSpotContact({email: 'blank.source@example.com', lead_source: 'Clara'}, 'test-key');
    const upsert = mock.calls.find((c) => c.url.includes('batch/upsert'));
    const properties = (upsert!.body as {inputs: Array<{properties: Record<string, string>}>}).inputs[0].properties;
    assert.equal(properties.lead_source, 'Clara');
  } finally {
    mock.restore();
  }
});

test('if the existing-contact lookup fails, upsert omits lead_source rather than overwriting', async () => {
  const mock = installFetchMock(async (url, init) => {
    if ((init?.method || 'GET').toUpperCase() === 'GET') {
      return new Response('unavailable', {status: 500});
    }
    return new Response(JSON.stringify({results: [{id: '15'}]}), {status: 200, headers: {'Content-Type': 'application/json'}});
  });
  try {
    await upsertHubSpotContact({email: 'unknown@example.com', lead_source: 'Clara', lifecyclestage: 'lead'}, 'test-key');
    const upsert = mock.calls.find((c) => c.url.includes('batch/upsert'));
    const properties = (upsert!.body as {inputs: Array<{properties: Record<string, string>}>}).inputs[0].properties;
    assert.ok(!('lead_source' in properties));
    assert.ok(!('lifecyclestage' in properties));
  } finally {
    mock.restore();
  }
});
