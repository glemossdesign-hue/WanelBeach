// Servidor do Wanel Beach (Cloudflare Worker): cria a cobrança no Mercado Pago e confirma a reserva
// quando o Mercado Pago avisa que o pagamento foi aprovado. Chaves secretas ficam nas variáveis da Cloudflare.
const MP = 'https://api.mercadopago.com';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const out = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const sbHeaders = (env, extra = {}) => ({ apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', ...extra });

// Sites autorizados a pedir pagamento a este servidor: o próprio endereço e os listados em ALLOWED_ORIGINS (separados por vírgula).
function allowedOrigin(request, env) {
  const o = request.headers.get('Origin');
  const list = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
  return o && (o === new URL(request.url).origin || list.includes(o)) ? o : null;
}

async function createCheckout(request, env) {
  try {
    const db = (path, init = {}) => fetch(`${env.SUPABASE_URL}${path}`, { ...init, headers: sbHeaders(env, init.headers) });

    // Quem está pedindo? Confere o login direto no Supabase (nunca confia só no navegador).
    const token = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
    const who = token ? await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${token}` } }) : null;
    if (!who || !who.ok) return out({ error: 'not_authenticated' }, 401);
    const uid = (await who.json()).id;

    // A reserva precisa ser do próprio cliente, estar pendente e dentro do prazo.
    const { booking_id } = await request.json().catch(() => ({}));
    if (!UUID.test(booking_id || '')) return out({ error: 'booking_not_payable' }, 400);
    const q = await db(`/rest/v1/bookings?id=eq.${booking_id}&select=id,user_id,status,total_price,hold_expires_at,booking_date,start_time,end_time`);
    const [b] = q.ok ? await q.json() : [];
    if (!b || b.user_id !== uid || b.status !== 'pending_payment' || new Date(b.hold_expires_at) <= new Date()) {
      return out({ error: 'booking_not_payable' }, 400);
    }

    const ins = await db('/rest/v1/payments', {
      method: 'POST', headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ booking_id: b.id, user_id: uid, amount: b.total_price, payment_provider: 'mercadopago', status: 'pending' })
    });
    if (!ins.ok) throw new Error(await ins.text());
    const [pay] = await ins.json();

    const site = new URL(request.url).origin;            // este servidor (recebe os avisos do Mercado Pago)
    const back = allowedOrigin(request, env) || site;     // site onde o cliente volta depois de pagar
    const res = await fetch(`${MP}/checkout/preferences`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ id: b.id, title: 'Reserva Wanel Beach', description: `${b.booking_date} · ${b.start_time.slice(0, 5)}–${b.end_time.slice(0, 5)}`, quantity: 1, currency_id: 'BRL', unit_price: Number(b.total_price) }],
        external_reference: pay.id,
        notification_url: `${site}/api/mp-webhook`,
        back_urls: { success: `${back}/?pagamento=ok`, pending: `${back}/?pagamento=pendente`, failure: `${back}/?pagamento=cancelado` },
        auto_return: 'approved',
        statement_descriptor: 'WANEL BEACH'
      })
    });
    const pref = await res.json();
    if (!res.ok) throw new Error(JSON.stringify(pref));
    await db(`/rest/v1/payments?id=eq.${pay.id}`, { method: 'PATCH', body: JSON.stringify({ provider_transaction_id: String(pref.id) }) });
    return out({ url: pref.init_point });
  } catch (e) {
    console.error(e);
    return out({ error: 'checkout_failed' }, 500);
  }
}

// Confere a assinatura do aviso (HMAC com a chave secreta do webhook).
async function validSignature(request, dataId, secret) {
  const parts = Object.fromEntries((request.headers.get('x-signature') || '').split(',').map((s) => s.trim().split('=')));
  if (!dataId || !parts.ts || !parts.v1 || !secret) return false;
  const manifest = `id:${dataId};request-id:${request.headers.get('x-request-id') || ''};ts:${parts.ts};`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(manifest)));
  const hex = [...mac].map((x) => x.toString(16).padStart(2, '0')).join('');
  return parts.v1.length === hex.length && [...parts.v1].reduce((d, ch, i) => d | (ch.charCodeAt(0) ^ hex.charCodeAt(i)), 0) === 0;
}

async function mpWebhook(request, env) {
  const url = new URL(request.url);
  const dataId = (url.searchParams.get('data.id') || '').toLowerCase();
  if (!(await validSignature(request, dataId, env.MP_WEBHOOK_SECRET))) return out({ error: 'invalid_signature' }, 401);
  if (url.searchParams.get('type') !== 'payment') return out({ ignored: true });

  try {
    // Não confiamos no corpo do aviso: perguntamos direto ao Mercado Pago o que aconteceu com esse pagamento.
    const r = await fetch(`${MP}/v1/payments/${encodeURIComponent(dataId)}`, { headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` } });
    const p = await r.json();
    if (!r.ok) return out({ error: 'payment_lookup_failed' }, 502);  // o Mercado Pago tenta de novo
    if (p.status !== 'approved' || !UUID.test(p.external_reference || '')) return out({ ignored: true, status: p.status });

    // O valor pago precisa ser igual ao valor da reserva.
    const q = await fetch(`${env.SUPABASE_URL}/rest/v1/payments?id=eq.${p.external_reference}&select=amount`, { headers: sbHeaders(env) });
    const [row] = q.ok ? await q.json() : [];
    if (!row || Number(row.amount) !== Number(p.transaction_amount)) return out({ error: 'amount_mismatch' }, 400);

    const method = p.payment_method_id === 'pix' ? 'PIX' : p.payment_type_id === 'debit_card' ? 'DEBIT_CARD' : p.payment_type_id === 'credit_card' ? 'CREDIT_CARD' : null;
    const rpc = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/confirm_booking_payment`, {
      method: 'POST', headers: sbHeaders(env),
      body: JSON.stringify({ p_payment_id: p.external_reference, p_provider: 'mercadopago', p_provider_transaction_id: String(p.id), p_event_id: `mp:${p.id}:approved`, p_method: method })
    });
    if (!rpc.ok) throw new Error(await rpc.text());
    return out(await rpc.json());
  } catch (e) {
    console.error(e);
    return out({ error: 'processing_failed' }, 500);
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const origin = allowedOrigin(request, env);
    const cors = origin ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' } : {};
    if (pathname === '/api/create-checkout') {
      if (request.method === 'OPTIONS') return new Response(null, { status: origin ? 204 : 403, headers: cors });
      if (request.method === 'POST') {
        const res = await createCheckout(request, env);
        const h = new Headers(res.headers); Object.entries(cors).forEach(([k, v]) => h.set(k, v));
        return new Response(res.body, { status: res.status, headers: h });
      }
    }
    if (request.method === 'POST' && pathname === '/api/mp-webhook') return mpWebhook(request, env);
    return out({ error: 'not_found' }, 404);
  }
};
