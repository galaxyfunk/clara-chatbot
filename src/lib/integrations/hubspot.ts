import type { HubSpotContactPayload } from '@/types/integrations';

const HUBSPOT_API_BASE = 'https://api.hubapi.com';

/** New Clara and Calendly contacts arrive as Lead. Existing contacts keep their stage. */
export const DEFAULT_LIFECYCLE_STAGE = 'lead';

/**
 * Lifecycle property to send on upsert.
 * `existingStage === null` means the contact is not in HubSpot yet, so write
 * the requested stage (default Lead). Any other value means the contact
 * already exists, so omit the property and leave their stage unchanged.
 */
export function lifecycleStageForUpsert(
  existingStage: string | null,
  requested?: string,
): string | undefined {
  if (existingStage !== null) return undefined;
  return requested ?? DEFAULT_LIFECYCLE_STAGE;
}

/**
 * Lead source to send on upsert.
 * New contacts, and existing contacts with a blank source, get the requested
 * value when the caller provided one. A source that is already set is left
 * unchanged. If lookup failed, omit the property rather than overwrite.
 */
export function leadSourceForUpsert(
  existingSource: string | null,
  requested?: string,
  lookupFailed = false,
): string | undefined {
  if (lookupFailed) return undefined;
  if (existingSource !== null && existingSource.trim() !== '') return undefined;
  const value = requested?.trim();
  return value ? value : undefined;
}

async function lookupExistingContact(
  email: string,
  apiKey: string,
): Promise<{ found: boolean; stage: string | null; leadSource: string | null; lookupFailed: boolean }> {
  try {
    const response = await fetch(
      `${HUBSPOT_API_BASE}/crm/v3/objects/contacts/${encodeURIComponent(email)}?idProperty=email&properties=lifecyclestage,lead_source`,
      {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
        },
      },
    );

    if (response.status === 404) {
      return { found: false, stage: null, leadSource: null, lookupFailed: false };
    }

    if (!response.ok) {
      console.error('[HubSpot] Contact lookup failed:', response.status);
      return { found: false, stage: null, leadSource: null, lookupFailed: true };
    }

    const data = await response.json() as { properties?: { lifecyclestage?: string; lead_source?: string } };
    const stage = typeof data?.properties?.lifecyclestage === 'string'
      ? data.properties.lifecyclestage
      : '';
    const leadSource = typeof data?.properties?.lead_source === 'string'
      ? data.properties.lead_source
      : '';
    return { found: true, stage, leadSource, lookupFailed: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[HubSpot] Contact lookup error:', message);
    return { found: false, stage: null, leadSource: null, lookupFailed: true };
  }
}

/**
 * Creates or updates a HubSpot contact by email (upsert).
 * Safe to call multiple times — same email = update, not duplicate.
 * Lifecycle is set to Lead only for new contacts. Existing contacts keep
 * their current stage, including when they book again.
 * Lead source is written only when the caller provides one and the contact
 * does not already have a source. Existing sources are left unchanged.
 */
export async function upsertHubSpotContact(
  payload: HubSpotContactPayload,
  apiKey: string
): Promise<{ success: boolean; contactId?: string; error?: string }> {
  console.log('[HubSpot] upsert contact', JSON.stringify({ has_summary: !!payload.clara_chat_summary, has_session_url: !!payload.clara_session_url }));

  try {
    const lookup = await lookupExistingContact(payload.email, apiKey);
    // If lookup failed we omit lifecycle rather than risk moving an existing
    // contact backwards (for example Customer or SQL down to Lead).
    const stage = lookup.lookupFailed
      ? undefined
      : lifecycleStageForUpsert(lookup.found ? (lookup.stage ?? '') : null, payload.lifecyclestage);
    const leadSource = leadSourceForUpsert(
      lookup.found ? (lookup.leadSource ?? '') : null,
      payload.lead_source,
      lookup.lookupFailed,
    );

    const properties: Record<string, string> = {
      email: payload.email,
    };
    if (leadSource) properties.lead_source = leadSource;
    if (stage) properties.lifecyclestage = stage;

    if (payload.firstname) properties.firstname = payload.firstname;
    if (payload.lastname) properties.lastname = payload.lastname;
    if (payload.company) properties.company = payload.company;
    if (payload.clara_chat_summary) {
      properties.clara_chat_summary = payload.clara_chat_summary.slice(0, 500);
    }
    if (payload.clara_session_url) {
      properties.clara_session_url = payload.clara_session_url;
    }

    const response = await fetch(
      `${HUBSPOT_API_BASE}/crm/v3/objects/contacts/batch/upsert`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          inputs: [{
            idProperty: 'email',
            id: payload.email,
            properties,
          }],
        }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.text();
      console.error('[HubSpot] Contact upsert failed:', response.status, String(errorBody).replace(/[\w.+-]+@[\w.-]+/g, '[email]').slice(0, 200));
      return { success: false, error: `HubSpot API error: ${response.status}` };
    }

    const data = await response.json();
    const contactId = data?.results?.[0]?.id;
    console.log('[HubSpot] API response status:', response.status, '| contact saved:', Boolean(contactId));
    return { success: true, contactId };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[HubSpot] upsertHubSpotContact error:', message);
    return { success: false, error: message };
  }
}
