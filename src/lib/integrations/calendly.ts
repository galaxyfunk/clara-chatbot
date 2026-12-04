import { upsertHubSpotContact } from '@/lib/integrations/hubspot';
import { summarizeConversation } from '@/lib/chat/summarize';
import { createClient } from '@supabase/supabase-js';
import type { ChatMessage } from '@/types/chat';

export interface CalendlyBookingPayload {
  email: string;
  name: string | null;
  eventName: string;
  startTime: string | null;
  sessionToken?: string;
  utmSource?: string | null;
}

export interface CalendlyWebhookBody {
  event?: string;
  payload?: {
    email?: string;
    name?: string;
    scheduled_event?: { name?: string; start_time?: string };
    tracking?: {
      utm_source?: string;
      utm_medium?: string;
      utm_content?: string;
    };
  };
}

/**
 * Clara booking links always set utm_source=clara (see appendUtmParams in
 * src/lib/chat/engine.ts). Website and direct bookings do not.
 */
export function bookingCameThroughClara(utmSource?: string | null): boolean {
  return (utmSource ?? '').trim().toLowerCase() === 'clara';
}

/**
 * Stamp lead_source Clara only when the booking arrived through Clara.
 * Otherwise leave lead_source unset so an existing value is not overwritten.
 */
export function leadSourceForClaraBooking(utmSource?: string | null): string | undefined {
  return bookingCameThroughClara(utmSource) ? 'Clara' : undefined;
}

export function bookingPayloadFromCalendlyWebhook(
  body: CalendlyWebhookBody,
): CalendlyBookingPayload | null {
  const email = typeof body.payload?.email === 'string' ? body.payload.email : undefined;
  if (!email) return null;

  const name = body.payload?.name;
  const eventName = body.payload?.scheduled_event?.name;
  const startTime = body.payload?.scheduled_event?.start_time;
  const tracking = body.payload?.tracking;

  return {
    email,
    name: typeof name === 'string' ? name : null,
    eventName: typeof eventName === 'string' && eventName ? eventName : 'Discovery Call',
    startTime: typeof startTime === 'string' ? startTime : null,
    sessionToken: typeof tracking?.utm_content === 'string' ? tracking.utm_content : undefined,
    utmSource: typeof tracking?.utm_source === 'string' ? tracking.utm_source : undefined,
  };
}

export async function handleCalendlyBooking(payload: CalendlyBookingPayload): Promise<void> {
  const { email, name, eventName, startTime } = payload;

  try {
    console.log('[Calendly] Booking confirmed');

    const apiKey = process.env.HUBSPOT_API_KEY;
    if (!apiKey) {
      console.error('[Calendly] HUBSPOT_API_KEY not set — cannot upgrade contact');
      return;
    }

    let claraChatSummary: string | undefined;
    let claraSessionUrl: string | undefined;

    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );

    if (payload.sessionToken) {
      try {
        const { data: chatSession } = await supabase
          .from('chat_sessions')
          .select('id, messages')
          .eq('session_token', payload.sessionToken)
          .single();

        if (chatSession) {
          claraSessionUrl = `${process.env.NEXT_PUBLIC_APP_URL}/dashboard/sessions/${chatSession.id}`;

          const messages = chatSession.messages as ChatMessage[] | null;
          if (messages && messages.length > 0) {
            const result = await summarizeConversation(messages);
            if (result.success && result.summary?.summary) {
              claraChatSummary = result.summary.summary.slice(0, 500);
            }
          }
        }
      } catch (e) {
        console.error('[Calendly] Session lookup failed:', e);
      }
    }

    const note = `Booked: ${eventName}${startTime ? ` — ${new Date(startTime).toLocaleString()}` : ''}`;
    const leadSource = leadSourceForClaraBooking(payload.utmSource);

    const hubspotPayload = {
      email,
      ...(name ? { firstname: name.split(' ')[0], lastname: name.split(' ').slice(1).join(' ') || undefined } : {}),
      lifecyclestage: 'lead',
      ...(leadSource ? { lead_source: leadSource } : {}),
      clara_chat_summary: claraChatSummary,
      clara_session_url: claraSessionUrl,
    };

    const result = await upsertHubSpotContact(hubspotPayload, apiKey);

    if (result.success && result.contactId) {
      console.log('[Calendly] HubSpot contact saved. contactId:', result.contactId);

      if (payload.sessionToken) {
        const { error: updateError } = await supabase
          .from('chat_sessions')
          .update({ booked_at: new Date().toISOString() })
          .eq('session_token', payload.sessionToken);
        if (updateError) {
          console.error('[Calendly] Failed to write booked_at to chat_sessions:', updateError);
        } else {
          console.log('[Calendly] booked_at written to chat_sessions');
        }
      }

      await addHubSpotNote(result.contactId, note, apiKey);
    } else {
      console.error('[Calendly] HubSpot upsert failed:', result.error);
    }
  } catch (error) {
    // Never throw — integrations fail silently per CONVENTIONS.md
    console.error('[Calendly] Failed to handle booking:', error);
  }
}

async function addHubSpotNote(contactId: string, note: string, apiKey: string): Promise<void> {
  try {
    const response = await fetch('https://api.hubapi.com/crm/v3/objects/notes', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        properties: {
          hs_note_body: note,
          hs_timestamp: new Date().toISOString(),
        },
        associations: [
          {
            to: { id: contactId },
            types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }],
          },
        ],
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error('[Calendly] Failed to add HubSpot note:', response.status, err);
    } else {
      console.log('[Calendly] Booking note added to HubSpot contact:', contactId);
    }
  } catch (error) {
    console.error('[Calendly] addHubSpotNote error:', error);
  }
}
