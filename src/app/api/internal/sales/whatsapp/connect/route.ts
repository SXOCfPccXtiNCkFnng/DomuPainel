import { NextRequest, NextResponse } from 'next/server';
import { requireDomuSalesKey } from '@/lib/internalApi';
import { connectEmbeddedSignup } from '@/lib/embeddedSignup';
import { ensureDomuSalesTenant, LOJA_SEGMENT } from '@/lib/domuSales';
import { logger } from '@/lib/logger';
import { readAccount } from '../../_shared';

export const dynamic = 'force-dynamic';

/**
 * Domu Sales → conecta o WhatsApp da conta (popup da Meta aberto em sales.domutech.digital).
 * Corpo: { account: { id, name, email }, code, wabaId?, phoneNumberId? }.
 * O code vale ~30 s: o Domu Sales chama assim que a Meta devolve.
 */
export async function POST(req: NextRequest) {
  const denied = requireDomuSalesKey(req);
  if (denied) return denied;
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const account = readAccount(body.account);
    if (!account) return NextResponse.json({ ok: false, error: 'Conta inválida.' }, { status: 400 });
    const code = String(body.code ?? '').trim();
    if (!code) return NextResponse.json({ ok: false, error: 'Faltou o código da Meta.' }, { status: 400 });

    const tenantId = await ensureDomuSalesTenant(account);
    const result = await connectEmbeddedSignup(tenantId, {
      code,
      wabaId: body.wabaId ? String(body.wabaId) : undefined,
      phoneNumberId: body.phoneNumberId ? String(body.phoneNumberId) : undefined,
      segment: LOJA_SEGMENT,
    });
    if (!result.ok) return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true, phone: result.whatsappPhone, coexistence: result.coexistence, warnings: result.warnings });
  } catch (err) {
    logger.error('internal.sales.connect_failed', { message: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ ok: false, error: 'Não foi possível conectar agora. Tente de novo.' }, { status: 500 });
  }
}
