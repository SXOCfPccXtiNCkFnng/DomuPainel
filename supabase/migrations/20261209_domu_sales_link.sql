-- Ligação com o Domu Sales (sales.domutech.digital).
-- Cada conta do Domu Sales que conecta o WhatsApp vira um tenant aqui, com segment 'loja_online'.
-- Ela não entra no painel: o Domu Sales chama a API interna (/api/internal/sales/*) com
-- DOMU_SALES_API_KEY. A cobrança é feita no Domu Sales, não pelo Asaas daqui.

ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS external_source VARCHAR(30);
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS external_ref VARCHAR(100);
-- E-mail do dono no Domu Sales: recebe o aviso quando a atendente passa a conversa.
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS external_email VARCHAR(320);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tenants_external
    ON public.tenants (external_source, external_ref)
    WHERE external_source IS NOT NULL;
