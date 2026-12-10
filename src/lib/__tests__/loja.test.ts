import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabaseServer', () => ({ supabaseAdmin: {} }));
vi.mock('@/lib/email', () => ({ sendEmail: vi.fn(async () => ({ ok: true, mode: 'dev' })), appBaseUrl: () => 'http://x' }));

import { buildLojaSystemPrompt, catalogForPrompt } from '@/lib/lojaPrompt';
import { executeLojaTool, lojaToolDeclarations, type LojaToolContext } from '@/lib/lojaTools';
import { assistantSettingsFromRow } from '@/lib/assistantPrompt';
import type { LojaCatalog } from '@/lib/domuSales';

const catalog: LojaCatalog = {
  owner: 'Ana',
  stores: [{ name: 'Achadinhos da Ana', slug: 'achadinhos', url: 'https://sales.domutech.digital/achadinhos', about: null }],
  products: [
    { id: 'p1', title: 'Fone de ouvido sem fio', price: 89.9, oldPrice: 129.9, category: 'Eletrônicos', own: false, link: 'https://sales.domutech.digital/r/p1?l=achadinhos&o=whatsapp', description: null, store: 'Achadinhos da Ana' },
    { id: 'p2', title: 'Sabonete artesanal de lavanda', price: 15, oldPrice: null, category: 'Beleza', own: true, link: 'https://sales.domutech.digital/achadinhos/p/p2-sabonete', description: null, store: 'Achadinhos da Ana' },
  ],
};

describe('atendente das lojas do Domu Sales', () => {
  it('põe os produtos com preço, tipo e link no prompt', () => {
    const text = catalogForPrompt(catalog);
    expect(text).toContain('Fone de ouvido sem fio');
    expect(text).toContain('PARCEIRA (compra pelo link)');
    expect(text).toContain('PRÓPRIO (pedido por aqui)');
    expect(text).toContain('o=whatsapp');
  });

  it('explica parceira e próprio só quando a loja tem cada tipo', () => {
    const settings = assistantSettingsFromRow(null);
    const both = buildLojaSystemPrompt({ settings, companyName: 'Achadinhos', catalog });
    expect(both).toContain('Produto de loja PARCEIRA');
    expect(both).toContain('passar_pedido');
    const onlyPartner = buildLojaSystemPrompt({ settings, companyName: 'Achadinhos', catalog: { ...catalog, products: [catalog.products[0]] } });
    expect(onlyPartner).not.toContain('passar_pedido');
  });

  it('só oferece passar_pedido quando há produto próprio', () => {
    const names = (own: boolean) => (lojaToolDeclarations(own) as { name: string }[]).map((t) => t.name);
    expect(names(false)).not.toContain('passar_pedido');
    expect(names(true)).toContain('passar_pedido');
  });

  it('buscar_produto acha pelo nome sem acento', async () => {
    const ctx = { catalog, ownerEmail: null } as unknown as LojaToolContext;
    const res = (await executeLojaTool('buscar_produto', { termo: 'sabonete lavanda' }, ctx)) as { produtos: { nome: string }[] };
    expect(res.produtos[0].nome).toBe('Sabonete artesanal de lavanda');
    const none = (await executeLojaTool('buscar_produto', { termo: 'geladeira' }, ctx)) as { produtos: unknown[] };
    expect(none.produtos).toHaveLength(0);
  });
});
