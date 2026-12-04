import { NextResponse } from 'next/server';
import { after } from 'next/server';
import { bookingPayloadFromCalendlyWebhook, handleCalendlyBooking } from '@/lib/integrations/calendly';

export async function POST(request: Request) {
  try {
    const body = await request.json();
    console.log('[Calendly] webhook received:', typeof body?.event === 'string' ? body.event : 'unknown');

    // Only process booking confirmations
    if (body.event !== 'invitee.created') {
      return NextResponse.json({ received: true });
    }

    const payload = bookingPayloadFromCalendlyWebhook(body);
    if (!payload) {
      return NextResponse.json({ error: 'No email in payload' }, { status: 400 });
    }

    after(async () => {
      await handleCalendlyBooking(payload);
    });

    return NextResponse.json({ received: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
