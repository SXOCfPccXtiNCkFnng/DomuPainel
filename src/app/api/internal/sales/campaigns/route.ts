import { NextRequest, NextResponse } from 'next/server';
import { requireDomuSalesKey } from '@/lib/internalApi';
import { domuSalesGate, findDomuSalesTenant, LOJA_SEGMENT } from '@/lib/domuSales';
import { supabaseAdmin } from '@/lib/supabaseServer';
import { scheduleSegmentTemplates, segmentTemplateDefs } from '@/lib/segmentTemplates';
import { createCampaignForTenant } from '@/lib/campaignCreate';
import { countDispatchesSince, startOfUtcMonthIso } from '@/lib/dispatchUsage';
import { extractTemplateVariables, MAX_PARAM_LENGTH, type TemplateParam } from '@/lib/templateParams';
import { logger } from '@/lib/logger';
import { readAccount } from '../_shared';

export const dynamic = 'force-dynamic';
/** O disparo imediato roda o primeiro lote dentro do POST; o resto vai pelo cron de campanhas. */
export const maxDuration = 60;

const MAX_RECIPIENTS = 5000;
const AUTO_VARS = new Set(['nome', 'empresa']);

async function eligibleLeadIds(tenantId: string): Promise<string[]> {
  const ids: string[] = [];
  for (let from = 0; from < MAX_RECIPIENTS; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from('leads')
      .select('id')
      .eq('tenant_id', tenantId)
      .or('opt_in.is.null,opt_in.eq.true')
      .order('created_at', { ascending: true })
      .range(from, Math.min(from + 999, MAX_RECIPIENTS - 1));
    if (error) throw error;
    ids.push(...(data || []).map((r) => r.id as string));
    if (!data || data.length < 1000) break;
  }
  return ids;
}

/**
 * Domu Sales → modelos da loja, contatos que podem receber, campanhas recentes e uso do mês.
 * GET ?account=<uuid>
 */
export async function GET(req: NextRequest) {
  const denied = requireDomuSalesKey(req);
  if (denied) return denied;
  const accountId = req.nextUrl.searchParams.get('account') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) return NextResponse.json({ ok: false, error: 'Conta inválida.' }, { status: 400 });
  const tenant = await findDomuSalesTenant(accountId);
  if (!tenant) return NextResponse.json({ ok: true, connected: false, templates: [], contacts: 0, campaigns: [], usedThisMonth: 0 });

  const defs = segmentTemplateDefs(LOJA_SEGMENT);
  const [{ data: rows }, { count: contacts }, { data: campaigns }, usedThisMonth, { data: tenantRow }] = await Promise.all([
    supabaseAdmin.from('hsm_templates').select('id, name, status, body_text, header_type').eq('tenant_id', tenant.id).in('name', defs.map((d) => d.name)),
    supabaseAdmin.from('leads').select('id', { count: 'exact', head: true }).eq('tenant_id', tenant.id).or('opt_in.is.null,opt_in.eq.true'),
    supabaseAdmin
      .from('campaigns')
      .select('id, name, status, total_leads, sent_count, delivered_count, read_count, failed_count, created_at, scheduled_at')
      .eq('tenant_id', tenant.id)
      .order('created_at', { ascending: false })
      .limit(10),
    countDispatchesSince(tenant.id, startOfUtcMonthIso()),
    supabaseAdmin.from('tenants').select('templates_provisioned_at').eq('id', tenant.id).maybeSingle(),
  ]);

  // Modelos ainda não enviados à Meta (conta nova ou falha): tenta de novo, no máximo a cada hora.
  const have = new Set((rows || []).map((r) => r.name));
  const last = tenantRow?.templates_provisioned_at ? new Date(tenantRow.templates_provisioned_at).getTime() : 0;
  if (defs.some((d) => !have.has(d.name)) && Date.now() - last > 60 * 60 * 1000) scheduleSegmentTemplates(tenant.id);

  const byName = new Map((rows || []).map((r) => [r.name, r]));
  return NextResponse.json({
    ok: true,
    connected: true,
    templates: defs.map((d) => {
      const row = byName.get(d.name);
      const body = row?.body_text || d.body;
      return {
        id: row?.id ?? null,
        name: d.name,
        description: d.description,
        status: row?.status ?? 'NOT_SENT',
        body,
        image: Boolean(d.image),
        variables: extractTemplateVariables(body).filter((v) => !AUTO_VARS.has(v)),
      };
    }),
    contacts: contacts ?? 0,
    campaigns: campaigns || [],
    usedThisMonth,
  });
}

/**
 * Domu Sales → dispara (ou agenda) para todos os contatos que podem receber.
 * Corpo: { account, templateName, values: { variavel: texto }, headerImageUrl?, scheduledAt?, monthlyLimit }.
 * {{nome}} vira o nome do contato e {{empresa}} o nome da loja; o resto vem em values.
 */
export async function POST(req: NextRequest) {
  const denied = requireDomuSalesKey(req);
  if (denied) return denied;
  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const account = readAccount(body.account);
    if (!account) return NextResponse.json({ ok: false, error: 'Conta inválida.' }, { status: 400 });
    const tenant = await findDomuSalesTenant(account.id);
    if (!tenant) return NextResponse.json({ ok: false, error: 'Conecte o WhatsApp antes de disparar.' }, { status: 409 });
    if ((await domuSalesGate(tenant.id)) !== 'allowed') {
      return NextResponse.json({ ok: false, error: 'Os disparos são do plano Pro com o pagamento em dia.' }, { status: 402 });
    }

    const def = segmentTemplateDefs(LOJA_SEGMENT).find((d) => d.name === body.templateName);
    if (!def) return NextResponse.json({ ok: false, error: 'Escolha uma mensagem.' }, { status: 400 });
    const { data: tpl } = await supabaseAdmin.from('hsm_templates').select('id, status, body_text').eq('tenant_id', tenant.id).eq('name', def.name).maybeSingle();
    if (!tpl || tpl.status !== 'APPROVED') {
      return NextResponse.json({ ok: false, error: 'Essa mensagem ainda está em análise na Meta. Costuma levar de minutos a 1 dia.' }, { status: 400 });
    }

    const values = (body.values ?? {}) as Record<string, unknown>;
    const params: TemplateParam[] = extractTemplateVariables(tpl.body_text).map((v) => {
      if (v === 'nome') return { source: 'contact_name' };
      if (v === 'empresa') return { source: 'company_name' };
      return { source: 'fixed', value: String(values[v] ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_PARAM_LENGTH) };
    });

    const leadIds = await eligibleLeadIds(tenant.id);
    if (!leadIds.length) return NextResponse.json({ ok: false, error: 'Ainda não há contatos: eles aparecem quando alguém conversa com o seu WhatsApp.' }, { status: 400 });

    const monthlyLimit = Number(body.monthlyLimit);
    if (monthlyLimit > 0) {
      const used = await countDispatchesSince(tenant.id, startOfUtcMonthIso());
      if (used + leadIds.length > monthlyLimit) {
        return NextResponse.json(
          { ok: false, error: `Esse disparo passaria do limite do mês (${monthlyLimit} mensagens). Já foram ${used}; este iria para ${leadIds.length} contatos.` },
          { status: 429 }
        );
      }
    }

    const scheduledAt = body.scheduledAt ? String(body.scheduledAt) : null;
    if (scheduledAt && (Number.isNaN(Date.parse(scheduledAt)) || Date.parse(scheduledAt) < Date.now() - 60_000)) {
      return NextResponse.json({ ok: false, error: 'Escolha um horário no futuro.' }, { status: 400 });
    }

    const when = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(
      scheduledAt ? new Date(scheduledAt) : new Date()
    );
    const created = await createCampaignForTenant(tenant.id, {
      name: `${def.description.replace(/\.$/, '')} · ${when}`.slice(0, 120),
      templateId: tpl.id,
      leadIds,
      scheduledAt,
      segment: LOJA_SEGMENT,
      templateParams: params,
      headerImageUrl: body.headerImageUrl,
    });
    if (!created.ok) return NextResponse.json({ ok: false, error: created.error }, { status: created.status });
    return NextResponse.json({ ok: true, campaign: created.campaign });
  } catch (err) {
    logger.error('internal.sales.campaign_failed', { message: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ ok: false, error: 'Não foi possível disparar agora. Tente de novo.' }, { status: 500 });
  }
}
