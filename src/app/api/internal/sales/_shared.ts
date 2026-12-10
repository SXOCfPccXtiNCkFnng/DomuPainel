import type { DomuSalesAccount } from '@/lib/domuSales';

/** Conta do Domu Sales enviada no corpo: id (uuid), nome e e-mail. */
export function readAccount(value: unknown): DomuSalesAccount | null {
  const v = (value ?? {}) as Record<string, unknown>;
  const id = String(v.id ?? '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const name = String(v.name ?? '').trim().slice(0, 120) || 'Loja Domu Sales';
  const email = String(v.email ?? '').trim().slice(0, 320);
  return { id, name, email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null };
}
