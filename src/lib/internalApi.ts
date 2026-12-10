import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';

/**
 * API interna para o Domu Sales: só aceita "Authorization: Bearer <DOMU_SALES_API_KEY>".
 * Sem a variável (ou curta demais), a API fica fechada.
 */
export function requireDomuSalesKey(req: NextRequest): NextResponse | null {
  const secret = process.env.DOMU_SALES_API_KEY || '';
  if (secret.length < 32) {
    return NextResponse.json({ ok: false, error: 'API interna desligada.' }, { status: 503 });
  }
  const header = req.headers.get('authorization') || '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return NextResponse.json({ ok: false, error: 'Não autorizado.' }, { status: 401 });
  }
  return null;
}

/** URL e chave para o PainelDomu chamar o Domu Sales de volta (catálogo da loja). */
export function domuSalesConfig(): { url: string; key: string } | null {
  const url = (process.env.DOMU_SALES_URL || '').replace(/\/+$/, '');
  const key = process.env.DOMU_SALES_API_KEY || '';
  return url && key.length >= 32 ? { url, key } : null;
}
