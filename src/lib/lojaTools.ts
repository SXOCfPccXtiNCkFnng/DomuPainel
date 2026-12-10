/**
 * Ferramentas da atendente das lojas do Domu Sales.
 * O dono não entra no PainelDomu: os avisos vão para o e-mail da conta do Domu Sales.
 */
import { handOffToTeam, type HandoffContext } from '@/lib/assistantTools';
import { sendEmail } from '@/lib/email';
import { brandedEmailHtml, escapeHtml } from '@/lib/emailTemplates';
import { formatPhoneBR } from '@/lib/validators';
import { normalizeText } from '@/lib/assistantRules';
import { logger } from '@/lib/logger';
import type { LojaCatalog } from '@/lib/domuSales';

type ToolResult = Record<string, unknown>;
const STRING = 'STRING';

export type LojaToolContext = HandoffContext & { catalog: LojaCatalog; ownerEmail: string | null };

/** Painel do Domu Sales, para o botão do e-mail. */
const SALES_PANEL = `${(process.env.DOMU_SALES_URL || 'https://sales.domutech.digital').replace(/\/+$/, '')}/painel/atendente`;

export const LOJA_HANDOFF_TOOLS = ['chamar_dono', 'passar_pedido'];

export function lojaToolDeclarations(hasOwn: boolean): unknown[] {
  const tools: unknown[] = [
    {
      name: 'buscar_produto',
      description: 'Procura produtos da loja pelo nome ou categoria. Use quando o produto pedido não estiver na lista dos DADOS.',
      parameters: {
        type: 'OBJECT',
        properties: { termo: { type: STRING, description: 'O que o cliente procura, em poucas palavras.' } },
        required: ['termo'],
      },
    },
    {
      name: 'chamar_dono',
      description:
        'Passa a conversa para o dono da loja (reclamação, problema com pedido, desconto, dúvida que não está nos dados, ou pedido para falar com uma pessoa). Depois disso você para de responder esta conversa.',
      parameters: {
        type: 'OBJECT',
        properties: { motivo: { type: STRING, description: 'Resumo curto do motivo, em português.' } },
        required: ['motivo'],
      },
    },
  ];
  if (hasOwn) {
    tools.push({
      name: 'passar_pedido',
      description: 'Envia ao dono o pedido de produtos PRÓPRIOS que o cliente confirmou. Só depois do cliente concordar com o resumo.',
      parameters: {
        type: 'OBJECT',
        properties: {
          itens: { type: STRING, description: 'Uma linha por item: quantidade x nome do produto.' },
          nome: { type: STRING, description: 'Nome de quem compra.' },
          entrega: { type: STRING, description: '"retirada" ou o endereço completo com bairro.' },
          observacao: { type: STRING, description: 'Pagamento, cor, tamanho ou outro detalhe (opcional).' },
        },
        required: ['itens', 'nome', 'entrega'],
      },
    });
  }
  return tools;
}

const clean = (v: unknown, max: number) =>
  String(v ?? '')
    .replace(/[\u0000-\u0008\u000B-\u001F]/g, '')
    .trim()
    .slice(0, max);

async function emailOwner(ctx: LojaToolContext, subject: string, heading: string, lines: [string, string][]) {
  if (!ctx.ownerEmail) return;
  const phone = formatPhoneBR(ctx.leadPhone) || ctx.leadPhone;
  const all: [string, string][] = [['Cliente', `${ctx.leadName} (${phone})`], ...lines, ['Última mensagem', `“${ctx.lastCustomerMessage.slice(0, 300)}”`]];
  const bodyHtml =
    all.map(([k, v]) => `<p style="margin:0 0 10px;"><strong>${escapeHtml(k)}:</strong> ${escapeHtml(v).replace(/\n/g, '<br>')}</p>`).join('') +
    '<p style="margin:12px 0 0;">A atendente parou de responder essa conversa por 12 horas. Responda pelo WhatsApp Business do celular.</p>';
  const sent = await sendEmail({
    to: ctx.ownerEmail,
    subject,
    html: brandedEmailHtml({ heading, bodyHtml, ctaLabel: 'Abrir o Domu Sales', ctaUrl: SALES_PANEL }),
    text: `${heading}\n\n${all.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nA atendente parou de responder essa conversa por 12 horas. Responda pelo WhatsApp Business do celular.`,
  });
  if (!sent.ok) logger.warn('loja.owner_email_failed', { tenantId: ctx.tenantId, error: sent.error });
}

function buscarProduto(args: Record<string, unknown>, ctx: LojaToolContext): ToolResult {
  const words = normalizeText(clean(args.termo, 80))
    .split(/\s+/)
    .filter((w) => w.length > 1);
  if (!words.length) return { erro: 'Diga o que procurar.' };
  const found = ctx.catalog.products
    .map((p) => {
      const hay = normalizeText(`${p.title} ${p.category ?? ''}`);
      return { p, score: words.filter((w) => hay.includes(w)).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ p }) => ({ nome: p.title, preco: p.price, tipo: p.own ? 'próprio' : 'parceira', link: p.link }));
  return found.length ? { produtos: found } : { produtos: [], observacao: 'Nada encontrado. Diga que não tem e mande o endereço da loja.' };
}

export async function executeLojaTool(name: string, args: Record<string, unknown>, ctx: LojaToolContext): Promise<ToolResult> {
  switch (name) {
    case 'buscar_produto':
      return buscarProduto(args, ctx);
    case 'chamar_dono': {
      const reason = clean(args.motivo, 250) || 'Cliente quer falar com o dono';
      const result = await handOffToTeam(ctx, reason, '/atendente');
      await emailOwner(ctx, `${ctx.companyName}: ${ctx.leadName} quer falar com você`, `${ctx.leadName} quer falar com você`, [['Motivo', reason]]);
      return { ...result, observacao: 'Dono avisado. Diga que ele responde por aqui em breve e encerre sem novas perguntas.' };
    }
    case 'passar_pedido': {
      const itens = clean(args.itens, 800);
      const nome = clean(args.nome, 120);
      const entrega = clean(args.entrega, 300);
      if (!itens || !nome || !entrega) return { erro: 'Faltou item, nome ou entrega. Pergunte ao cliente.' };
      const obs = clean(args.observacao, 300);
      const result = await handOffToTeam(ctx, `Pedido novo: ${itens.replace(/\n/g, '; ')}`, '/atendente');
      await emailOwner(ctx, `${ctx.companyName}: pedido novo de ${nome}`, `Pedido novo de ${nome}`, [
        ['Itens', itens],
        ['Entrega', entrega],
        ...(obs ? ([['Observação', obs]] as [string, string][]) : []),
      ]);
      return { ...result, observacao: 'Pedido enviado ao dono. Diga que ele confirma o valor final e a entrega por aqui em breve.' };
    }
    default:
      return { erro: `Ferramenta desconhecida: ${name}` };
  }
}
