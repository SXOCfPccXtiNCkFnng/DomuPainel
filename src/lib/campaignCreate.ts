/**
 * Cria a campanha (fila em campaign_logs) e dispara o primeiro lote, ou agenda.
 * Usado pela tela de campanhas do painel e pela API interna do Domu Sales.
 * Quem chama já conferiu assinatura e limites do plano; aqui ficam as travas da Meta,
 * do modelo aprovado, das variáveis e do opt-out.
 */
import { supabaseAdmin } from '@/lib/supabaseServer';
import { isValidCampaignImageUrl } from '@/lib/templateImages';
import { dispatchCampaignPending } from '@/lib/campaignDispatch';
import { ensureTemplateIdForTenant } from '@/lib/globalTemplates';
import { assertMetaDispatchAllowed } from '@/lib/metaDispatchGuard';
import { chunk } from '@/lib/batch';
import { defaultParams, extractTemplateVariables, validateTemplateParams } from '@/lib/templateParams';

export type CreateCampaignInput = {
  name: string;
  templateId?: string;
  templateName?: string;
  leadIds: string[];
  scheduledAt?: string | null;
  segment?: string;
  templateParams?: unknown;
  headerImageUrl?: unknown;
  propertyId?: string | null;
};

export type CreatedCampaign = {
  id: string;
  name: string;
  status: string;
  sentCount: number;
  deliveredCount: number;
  readCount: number;
  failedCount: number;
  totalLeads: number;
  scheduledAt: string | null;
  propertyId: string | null;
  templateName: string | null;
};

export type CreateCampaignResult = { ok: true; campaign: CreatedCampaign } | { ok: false; status: number; error: string };

export async function createCampaignForTenant(tenantId: string, input: CreateCampaignInput): Promise<CreateCampaignResult> {
  const { name, templateName, templateId, leadIds, propertyId, scheduledAt, segment = 'geral' } = input;

  // Em lotes: `.in()` com centenas de IDs estoura o tamanho da URL e cada
  // consulta para em 1000 linhas — campanhas grandes falhavam ou saíam pela metade.
  const uniqueLeadIds = [...new Set(leadIds.map((id: unknown) => String(id)))];
  const selectedLeads: { id: string; opt_in: boolean | null; name: string | null; phone: string | null }[] = [];
  for (const ids of chunk(uniqueLeadIds)) {
    const { data, error: leadsError } = await supabaseAdmin.from('leads').select('id, opt_in, name, phone').eq('tenant_id', tenantId).in('id', ids);
    if (leadsError) throw leadsError;
    selectedLeads.push(...(data || []));
  }
  const eligibleCount = selectedLeads.filter((lead) => lead.opt_in !== false).length;
  if (eligibleCount === 0) {
    return {
      ok: false,
      status: 400,
      error: 'Nenhum contato desta lista pode receber campanha. Quem pediu para parar (opt-out) fica de fora, como a Meta exige.',
    };
  }

  const metaGate = await assertMetaDispatchAllowed(tenantId, eligibleCount, {
    scheduled: Boolean(scheduledAt),
  });
  if (!metaGate.ok) return { ok: false, status: 403, error: metaGate.error };

  const isScheduled = Boolean(scheduledAt);
  const nowIso = new Date().toISOString();

  const resolvedTemplateId = await ensureTemplateIdForTenant(tenantId, templateId, templateName);
  if (!resolvedTemplateId) {
    return { ok: false, status: 400, error: 'Por favor, selecione um modelo de mensagem aprovado para iniciar o disparo.' };
  }

  const { data: templateRow } = await supabaseAdmin
    .from('hsm_templates')
    .select('status, body_text, header_type')
    .eq('id', resolvedTemplateId)
    .eq('tenant_id', tenantId)
    .maybeSingle();
  if (templateRow?.status !== 'APPROVED') {
    return {
      ok: false,
      status: 400,
      error: 'A Meta só deixa a empresa iniciar conversa com um template aprovado. Aguarde a aprovação em Templates antes de disparar.',
    };
  }

  // Valor de cada variável do template: vem do assistente; sem isso, usa a
  // sugestão padrão (nome do contato / empresa) — e recusa se alguma
  // variável precisar de um texto que não foi informado.
  const templateVariables = extractTemplateVariables(templateRow?.body_text);
  const paramsCheck = validateTemplateParams(
    templateVariables,
    Array.isArray(input.templateParams) ? input.templateParams : defaultParams(templateVariables)
  );
  if (!paramsCheck.ok) return { ok: false, status: 400, error: paramsCheck.error };
  const templateParams = paramsCheck.params;

  // Modelo com imagem no topo: a campanha precisa da imagem (a Meta baixa o link em cada envio).
  const needsImage = templateRow?.header_type === 'IMAGE';
  if (needsImage && !isValidCampaignImageUrl(input.headerImageUrl)) {
    return { ok: false, status: 400, error: 'Este modelo tem imagem no topo: escolha a imagem da campanha (upload ou link https).' };
  }

  const campaignPayload: Record<string, unknown> = {
    tenant_id: tenantId,
    template_id: resolvedTemplateId,
    name,
    segment,
    status: isScheduled ? 'SCHEDULED' : 'RUNNING',
    scheduled_at: isScheduled ? new Date(scheduledAt as string).toISOString() : null,
    started_at: isScheduled ? null : nowIso,
    total_leads: selectedLeads.length,
    sent_count: 0,
    delivered_count: 0,
    read_count: 0,
    failed_count: 0,
    template_params: templateParams,
    ...(needsImage ? { header_image_url: input.headerImageUrl } : {}),
  };
  if (propertyId) {
    // Confirma que o imóvel é do próprio tenant antes de gravar a referência —
    // senão daria pra criar uma campanha apontando pro property_id de outra empresa.
    const { data: ownedProperty } = await supabaseAdmin.from('properties').select('id').eq('id', propertyId).eq('tenant_id', tenantId).maybeSingle();
    if (ownedProperty) campaignPayload.property_id = propertyId;
  }

  let { data: campaign, error: campError } = await supabaseAdmin.from('campaigns').insert(campaignPayload).select('*').single();

  if (campError && propertyId) {
    delete campaignPayload.property_id;
    const retry = await supabaseAdmin.from('campaigns').insert(campaignPayload).select('*').single();
    campaign = retry.data;
    campError = retry.error;
  }

  // Migration de template_params ainda não rodou: só dá para seguir sem a
  // coluna se nenhuma variável usa texto fixo (o disparo recalcula o padrão).
  if (campError && String(campError.message || '').includes('template_params')) {
    if (templateParams.some((p) => p.source === 'fixed')) {
      throw new Error('Coluna campaigns.template_params ausente — rode a migration 20261008_campaign_template_params.');
    }
    delete campaignPayload.template_params;
    const retry = await supabaseAdmin.from('campaigns').insert(campaignPayload).select('*').single();
    campaign = retry.data;
    campError = retry.error;
  }

  if (campError) throw campError;
  if (!campaign) throw new Error('Campanha não criada.');

  const leadList = selectedLeads;
  const logs = leadList.map((lead) => ({
    tenant_id: tenantId,
    campaign_id: campaign.id,
    lead_id: lead.id,
    // Quem recebeu fica registrado mesmo se o contato for excluído depois.
    recipient_name: lead.name || null,
    recipient_phone: lead.phone || null,
    status: lead.opt_in === false ? 'FAILED' : 'PENDING',
    error_message: lead.opt_in === false ? 'Opt-out: contato pediu para não receber.' : null,
  }));

  for (const part of chunk(logs, 1000)) {
    let { error: logError } = await supabaseAdmin.from('campaign_logs').insert(part);
    // Migration do histórico ainda não aplicada: grava sem o nome/telefone.
    if (logError && (logError.code === 'PGRST204' || logError.code === '42703')) {
      ({ error: logError } = await supabaseAdmin.from('campaign_logs').insert(part.map(({ recipient_name: _n, recipient_phone: _p, ...rest }) => rest)));
    }
    if (logError) {
      // Sem a fila de envio a campanha "concluiria" com zero envios: marca falha e avisa.
      console.error('[Campaign logs insert]', logError);
      await supabaseAdmin
        .from('campaigns')
        .update({ status: 'FAILED', completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('id', campaign.id)
        .eq('tenant_id', tenantId);
      return { ok: false, status: 500, error: 'Não foi possível montar a fila de envio. Nenhuma mensagem foi enviada; tente de novo.' };
    }
  }

  let finalStatus = isScheduled ? 'SCHEDULED' : 'RUNNING';
  let sent = 0;
  let failed = 0;

  if (!isScheduled) {
    try {
      const result = await dispatchCampaignPending(campaign.id, { tenantId });
      finalStatus = result.campaignStatus;
      sent = result.sent;
      failed = result.failed;
    } catch (dispatchErr) {
      console.error('[Campaigns API Immediate Dispatch Error]', dispatchErr);
    }
  }

  return {
    ok: true,
    campaign: {
      id: campaign.id,
      name: campaign.name,
      status: finalStatus,
      sentCount: sent,
      deliveredCount: 0,
      readCount: 0,
      failedCount: failed,
      totalLeads: leadList.length,
      scheduledAt: campaign.scheduled_at,
      propertyId: propertyId || null,
      templateName: templateName || null,
    },
  };
}
