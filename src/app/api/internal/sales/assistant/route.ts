import { NextRequest, NextResponse } from 'next/server';
import { requireDomuSalesKey } from '@/lib/internalApi';
import { findDomuSalesTenant } from '@/lib/domuSales';
import { supabaseAdmin } from '@/lib/supabaseServer';
import { validateAssistantSettings } from '@/lib/assistantPrompt';
import { logger } from '@/lib/logger';
import { readAccount } from '../_shared';

export const dynamic = 'force-dynamic';

/**
 * Domu Sales → liga/desliga e configura a atendente da conta.
 * Corpo: { account: { id, name, email }, settings: { enabled, assistant_name, tone, use_emojis,
 * about, extra_info, payment_methods, greeting, promo_text, promo_until } }.
 * O WhatsApp precisa estar conectado antes (a conta só existe aqui depois de conectar).
 */
export async function PUT(req: NextRequest) {
  const denied = requireDomuSalesKey(req);
  if (denied) return denied;
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const account = readAccount(body.account);
    if (!account) return NextResponse.json({ ok: false, error: 'Conta inválida.' }, { status: 400 });
    const tenant = await findDomuSalesTenant(account.id);
    if (!tenant) return NextResponse.json({ ok: false, error: 'Conecte o WhatsApp antes de ligar a atendente.' }, { status: 409 });

    const parsed = validateAssistantSettings((body.settings ?? {}) as Record<string, unknown>);
    if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
    const s = parsed.settings;
    const { error } = await supabaseAdmin.from('assistant_settings').upsert(
      {
        tenant_id: tenant.id,
        enabled: s.enabled,
        assistant_name: s.assistant_name || null,
        tone: s.tone,
        use_emojis: s.use_emojis,
        show_prices: true,
        about: s.about || null,
        address: null,
        payment_methods: s.payment_methods,
        extra_info: s.extra_info || null,
        promo_text: s.promo_text || null,
        promo_until: s.promo_until || null,
        greeting: s.greeting || null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'tenant_id' }
    );
    if (error) throw error;
    await supabaseAdmin.from('tenants').update({ external_email: account.email, updated_at: new Date().toISOString() }).eq('id', tenant.id);
    return NextResponse.json({ ok: true, settings: s });
  } catch (err) {
    logger.error('internal.sales.assistant_failed', { message: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ ok: false, error: 'Não foi possível salvar agora. Tente de novo.' }, { status: 500 });
  }
}
