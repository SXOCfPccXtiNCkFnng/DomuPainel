import { NextRequest, NextResponse } from 'next/server';
import { requireDomuSalesKey } from '@/lib/internalApi';
import { findDomuSalesTenant } from '@/lib/domuSales';
import { supabaseAdmin } from '@/lib/supabaseServer';
import { assistantSettingsFromRow } from '@/lib/assistantPrompt';
import { ASSISTANT_SENDER_TYPE } from '@/lib/assistantTiming';

export const dynamic = 'force-dynamic';

/**
 * Domu Sales → situação do WhatsApp e da atendente da conta.
 * GET ?account=<uuid> → { connected, phone, assistant, replies7d }.
 */
export async function GET(req: NextRequest) {
  const denied = requireDomuSalesKey(req);
  if (denied) return denied;
  const accountId = req.nextUrl.searchParams.get('account') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) return NextResponse.json({ ok: false, error: 'Conta inválida.' }, { status: 400 });

  const tenant = await findDomuSalesTenant(accountId);
  if (!tenant) return NextResponse.json({ ok: true, connected: false, phone: null, assistant: assistantSettingsFromRow(null), replies7d: 0 });

  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const [{ data: cred }, { data: settings }, { count }] = await Promise.all([
    supabaseAdmin.from('tenant_credentials').select('is_verified').eq('tenant_id', tenant.id).maybeSingle(),
    supabaseAdmin.from('assistant_settings').select('*').eq('tenant_id', tenant.id).maybeSingle(),
    supabaseAdmin
      .from('chat_messages')
      .select('id', { count: 'exact', head: true })
      .eq('tenant_id', tenant.id)
      .eq('sender_type', ASSISTANT_SENDER_TYPE)
      .gte('created_at', since),
  ]);
  return NextResponse.json({
    ok: true,
    connected: cred?.is_verified === true,
    phone: tenant.whatsapp_number || null,
    assistant: assistantSettingsFromRow(settings as Record<string, unknown> | null),
    replies7d: count ?? 0,
  });
}
