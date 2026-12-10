import { NextRequest, NextResponse } from 'next/server';
import { internalErrorResponse } from '@/lib/errors';
import { supabaseAdmin } from '@/lib/supabaseServer';
import { requireAuth, requireDispatcher } from '@/lib/requireAuth';
import { isSubscriptionAllowedToDispatch } from '@/lib/billing';
import {
  getPlanDailyLimit,
  getPlanMonthlyLimit,
  isUnlimitedPlanLimit,
  normalizePlanTier,
} from '@/lib/planLimits';
import { createCampaignForTenant } from '@/lib/campaignCreate';
import { countDispatchesSince, startOfUtcDayIso, startOfUtcMonthIso } from '@/lib/dispatchUsage';

export const dynamic = 'force-dynamic';
/** O disparo imediato roda o primeiro lote (~40s) dentro do POST. */
export const maxDuration = 60;

const countSentInPeriod = countDispatchesSince;

export async function GET(req: NextRequest) {
  try {
    const auth = await requireAuth(req);
    if ('error' in auth) return auth.error;
    const tenantId = auth.session.tenantId;

    const { data, error } = await supabaseAdmin
      .from('campaigns')
      .select('*, hsm_templates(name)')
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    const propertyIds = Array.from(
      new Set((data || []).map((c: any) => c.property_id).filter(Boolean))
    );
    let propertyMap: Record<string, { title: string; code: string }> = {};
    if (propertyIds.length > 0) {
      const { data: props } = await supabaseAdmin
        .from('properties')
        .select('id, title, code')
        .eq('tenant_id', tenantId)
        .in('id', propertyIds);
      (props || []).forEach((p: any) => {
        propertyMap[p.id] = { title: p.title, code: p.code };
      });
    }

    const campaigns = (data || []).map((c: any) => ({
      id: c.id,
      name: c.name,
      segment: c.segment,
      status: c.status,
      scheduledAt: c.scheduled_at,
      createdAt: c.created_at,
      totalLeads: c.total_leads || 0,
      sentCount: c.sent_count || 0,
      deliveredCount: c.delivered_count || 0,
      readCount: c.read_count || 0,
      failedCount: c.failed_count || 0,
      templateName: c.hsm_templates?.name || 'Modelo',
      propertyId: c.property_id || null,
      propertyTitle: c.property_id ? propertyMap[c.property_id]?.title || null : null,
      propertyCode: c.property_id ? propertyMap[c.property_id]?.code || null : null,
    }));

    return NextResponse.json({ success: true, campaigns });
  } catch (error: any) {
    console.error('[Campaigns GET]', error);
    return internalErrorResponse('api.campaigns', error);
  }
}

/**
 * POST — cria campanha + logs PENDING.
 * Imediato: processa envio agora. Agendado: fica SCHEDULED até /api/campaigns/run-due.
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await requireDispatcher(req);
    if ('error' in auth) return auth.error;
    const tenantId = auth.session.tenantId;

    const body = await req.json();
    const {
      name,
      templateName,
      templateId,
      leadIds,
      propertyId,
      scheduledAt,
      segment = 'geral',
    } = body;

    if (!name || !Array.isArray(leadIds) || leadIds.length === 0) {
      return NextResponse.json(
        { success: false, error: 'Nome da campanha e leadIds são obrigatórios.' },
        { status: 400 }
      );
    }

    const { data: subscription } = await supabaseAdmin
      .from('subscriptions')
      .select('plan_tier, monthly_message_limit, status')
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (!isSubscriptionAllowedToDispatch(subscription?.status)) {
      return NextResponse.json(
        {
          success: false,
          error:
            subscription?.status === 'PENDING_PAYMENT'
              ? 'Conclua o pagamento da assinatura para disparar campanhas.'
              : 'Assinatura inativa ou vencida. Atualize o plano em Assinatura.',
        },
        { status: 402 }
      );
    }

    const planTier = normalizePlanTier(subscription?.plan_tier);
    const fromSub = Number(subscription?.monthly_message_limit);
    const monthlyLimit = fromSub > 0 ? fromSub : getPlanMonthlyLimit(planTier);
    const dailyLimit = getPlanDailyLimit(planTier);
    const batchSize = leadIds.length;

    if (!isUnlimitedPlanLimit(monthlyLimit)) {
      const usedMonth = await countSentInPeriod(tenantId, startOfUtcMonthIso());
      if (usedMonth + batchSize > monthlyLimit) {
        return NextResponse.json(
          {
            success: false,
            error: `Limite mensal do plano (${monthlyLimit} disparos) seria excedido. Já usados: ${usedMonth}.`,
          },
          { status: 429 }
        );
      }
    }

    if (dailyLimit != null) {
      const usedDay = await countSentInPeriod(tenantId, startOfUtcDayIso());
      if (usedDay + batchSize > dailyLimit) {
        return NextResponse.json(
          {
            success: false,
            error: `Limite diário do plano (${dailyLimit} disparos) seria excedido. Já usados hoje: ${usedDay}.`,
          },
          { status: 429 }
        );
      }
    }

    const created = await createCampaignForTenant(tenantId, {
      name,
      templateId,
      templateName,
      leadIds,
      propertyId,
      scheduledAt,
      segment,
      templateParams: body.templateParams,
      headerImageUrl: body.headerImageUrl,
    });
    if (!created.ok) {
      return NextResponse.json({ success: false, error: created.error }, { status: created.status });
    }
    return NextResponse.json({ success: true, campaign: created.campaign });
  } catch (error: any) {
    console.error('[Campaigns API POST Error]', error);
    let friendly = error.message || 'Erro ao registrar o disparo.';
    const lower = String(friendly).toLowerCase();
    if (lower.includes('uuid') || lower.includes('syntax') || lower.includes('invalid input')) {
      friendly = 'O modelo de mensagem selecionado precisa ser revalidado. Selecione o modelo novamente.';
    } else if (lower.includes('fkey') || lower.includes('foreign key')) {
      friendly = 'O modelo ou imóvel selecionado não foi encontrado na sua conta.';
    } else if (lower.includes('schema cache') || lower.includes('column') || lower.includes('relation')) {
      friendly = 'O banco de dados está sincronizando seus recursos. Tente novamente em instantes.';
    }
    return NextResponse.json({ success: false, error: friendly }, { status: 500 });
  }
}
