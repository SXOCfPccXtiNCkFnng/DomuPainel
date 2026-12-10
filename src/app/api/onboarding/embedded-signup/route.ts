import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabaseServer';
import { requireAdmin } from '@/lib/requireAuth';
import { isValidBrazilianPhone } from '@/lib/validators';
import { logger } from '@/lib/logger';
import { connectEmbeddedSignup } from '@/lib/embeddedSignup';

export const dynamic = 'force-dynamic';

/**
 * Troca o código do WhatsApp Embedded Signup (JS SDK popup) por um Business
 * Integration System User access token. O código expira em ~30s — chamar
 * assim que o cliente recebe a resposta do FB.login. A lógica fica em
 * lib/embeddedSignup.ts (a API interna do Domu Sales usa a mesma).
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await requireAdmin(req);
    if ('error' in auth) return auth.error;
    const tenantId = auth.session.tenantId;

    const body = await req.json();
    const { code, wabaId, phoneNumberId, whatsappPhone, companyName, segment, ownerName, cityState } = body;

    if (!code) {
      return NextResponse.json(
        {
          success: false,
          error: 'Faltou o código de autorização do Embedded Signup da Meta.',
        },
        { status: 400 }
      );
    }

    if (whatsappPhone && !isValidBrazilianPhone(whatsappPhone)) {
      return NextResponse.json(
        { success: false, error: 'Informe um número de WhatsApp válido, com DDD (ex: 11 98765-4321).' },
        { status: 400 }
      );
    }

    const result = await connectEmbeddedSignup(tenantId, {
      code: String(code),
      wabaId: wabaId ? String(wabaId) : undefined,
      phoneNumberId: phoneNumberId ? String(phoneNumberId) : undefined,
      whatsappPhone: whatsappPhone ? String(whatsappPhone) : undefined,
      companyName: companyName || undefined,
      segment: segment || undefined,
    });
    if (!result.ok) {
      return NextResponse.json({ success: false, error: result.error }, { status: result.status });
    }

    if (ownerName) {
      await supabaseAdmin
        .from('users')
        .update({ name: ownerName, phone: result.whatsappPhone, updated_at: new Date().toISOString() })
        .eq('tenant_id', tenantId)
        .eq('role', 'ADMIN');
    }

    return NextResponse.json({
      success: true,
      message: 'WhatsApp conectado via Meta Embedded Signup.',
      wabaId: result.wabaId,
      phoneNumberId: result.phoneNumberId,
      whatsappPhone: result.whatsappPhone || null,
      verifyToken: result.verifyToken,
      cityState: cityState || null,
      warnings: result.warnings,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Erro interno.';
    logger.error('onboarding.embedded_signup_error', { message });
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
