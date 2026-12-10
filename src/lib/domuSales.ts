/**
 * Contas do Domu Sales (sales.domutech.digital) aqui no PainelDomu.
 * Cada conta de lá vira um tenant com segment 'loja_online', sem usuário de login:
 * o Domu Sales cuida da tela e chama a API interna. A cobrança é feita lá.
 */
import { supabaseAdmin } from '@/lib/supabaseServer';
import { domuSalesConfig } from '@/lib/internalApi';
import { logger } from '@/lib/logger';

export const DOMU_SALES_SOURCE = 'domu_sales';
export const LOJA_SEGMENT = 'loja_online';

export type DomuSalesAccount = { id: string; name: string; email?: string | null };

export function isLojaSegment(segment: string | null | undefined): boolean {
  return segment === LOJA_SEGMENT;
}

export async function findDomuSalesTenant(accountId: string): Promise<{ id: string; name: string; whatsapp_number: string | null } | null> {
  const { data } = await supabaseAdmin
    .from('tenants')
    .select('id, name, whatsapp_number')
    .eq('external_source', DOMU_SALES_SOURCE)
    .eq('external_ref', accountId)
    .maybeSingle();
  return data ?? null;
}

/** Acha ou cria o tenant da conta do Domu Sales. */
export async function ensureDomuSalesTenant(account: DomuSalesAccount): Promise<string> {
  const found = await findDomuSalesTenant(account.id);
  if (found) {
    await supabaseAdmin
      .from('tenants')
      .update({ name: account.name.slice(0, 255), external_email: account.email || null, updated_at: new Date().toISOString() })
      .eq('id', found.id);
    return found.id;
  }
  const slug = `sales-${account.id.replace(/[^a-z0-9]/gi, '').slice(0, 24).toLowerCase()}`;
  const { data, error } = await supabaseAdmin
    .from('tenants')
    .insert({
      name: account.name.slice(0, 255) || 'Loja Domu Sales',
      slug,
      segment: LOJA_SEGMENT,
      business_segment: LOJA_SEGMENT,
      whatsapp_number: '',
      coexistence_status: 'DISCONNECTED',
      status: 'ACTIVE',
      external_source: DOMU_SALES_SOURCE,
      external_ref: account.id,
      external_email: account.email || null,
    })
    .select('id')
    .single();
  if (error?.code === '23505') {
    // Duas chamadas ao mesmo tempo: a outra criou primeiro.
    const again = await findDomuSalesTenant(account.id);
    if (again) return again.id;
  }
  if (error || !data) throw new Error(error?.message || 'Não foi possível criar a conta no PainelDomu.');
  return data.id as string;
}

/** Conta cobrada pelo Domu Sales (não passa pela assinatura do PainelDomu). */
export async function isDomuSalesTenant(tenantId: string): Promise<boolean> {
  const { data } = await supabaseAdmin.from('tenants').select('external_source').eq('id', tenantId).maybeSingle();
  return data?.external_source === DOMU_SALES_SOURCE;
}

/**
 * Liga e desliga sozinho: para conta do Domu Sales, quem decide é o Domu Sales (plano Pro e
 * pagamento em dia), perguntado na hora. 'not_external' = conta normal do PainelDomu (vale a
 * assinatura daqui). Sem resposta do Domu Sales, bloqueia (melhor não enviar do que enviar sem pagar).
 */
export async function domuSalesGate(tenantId: string): Promise<'not_external' | 'allowed' | 'blocked'> {
  const { data } = await supabaseAdmin.from('tenants').select('external_source, external_ref').eq('id', tenantId).maybeSingle();
  if (data?.external_source !== DOMU_SALES_SOURCE || !data.external_ref) return 'not_external';
  const cfg = domuSalesConfig();
  if (!cfg) return 'blocked';
  try {
    const res = await fetch(`${cfg.url}/api/painel-domu/acesso?account=${encodeURIComponent(data.external_ref)}`, {
      headers: { Authorization: `Bearer ${cfg.key}` },
      signal: AbortSignal.timeout(5000),
      cache: 'no-store',
    });
    const body = (await res.json().catch(() => ({}))) as { allowed?: boolean };
    return res.ok && body.allowed === true ? 'allowed' : 'blocked';
  } catch (err) {
    logger.warn('loja.access_check_failed', { tenantId, message: err instanceof Error ? err.message : String(err) });
    return 'blocked';
  }
}

export type LojaProduct = {
  id: string;
  title: string;
  price: number | null;
  oldPrice: number | null;
  category: string | null;
  /** Produto que a pessoa tem em mãos (pedido pelo WhatsApp); senão é de loja parceira (link). */
  own: boolean;
  link: string;
  description: string | null;
  store: string;
};

export type LojaCatalog = {
  /** Plano Pro e pagamento em dia no Domu Sales. */
  allowed?: boolean;
  owner: string;
  stores: { name: string; slug: string; url: string; about: string | null }[];
  products: LojaProduct[];
};

/** Catálogo das lojas da conta, pedido ao Domu Sales na hora (sempre o preço atual). */
export async function loadLojaCatalog(tenantId: string): Promise<{ catalog: LojaCatalog; email: string | null } | null> {
  const cfg = domuSalesConfig();
  if (!cfg) {
    logger.warn('loja.catalog_not_configured', { tenantId });
    return null;
  }
  const { data: tenant } = await supabaseAdmin.from('tenants').select('external_ref, external_email').eq('id', tenantId).maybeSingle();
  if (!tenant?.external_ref) return null;
  try {
    const res = await fetch(`${cfg.url}/api/painel-domu/catalogo?account=${encodeURIComponent(tenant.external_ref)}`, {
      headers: { Authorization: `Bearer ${cfg.key}` },
      signal: AbortSignal.timeout(6000),
      cache: 'no-store',
    });
    if (!res.ok) {
      logger.warn('loja.catalog_failed', { tenantId, status: res.status });
      return null;
    }
    const catalog = (await res.json()) as LojaCatalog;
    return { catalog, email: tenant.external_email ?? null };
  } catch (err) {
    logger.warn('loja.catalog_failed', { tenantId, message: err instanceof Error ? err.message : String(err) });
    return null;
  }
}
