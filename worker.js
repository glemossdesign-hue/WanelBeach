// Servidor do Wanel Beach (Cloudflare Worker): cria o pagamento no Stripe e confirma a reserva quando o Stripe avisa que foi pago.
// Chaves secretas ficam nas variáveis do projeto na Cloudflare, nunca neste arquivo.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const out = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
async function createCheckout(request, env) {
  try {
    const db = (path, init = {}) => fetch(`${env.SUPABASE_URL}${path}`, {
      ...init,
      headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) }
    });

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
      body: JSON.stringify({ booking_id: b.id, user_id: uid, amount: b.total_price, payment_provider: 'stripe', status: 'pending' })
    });
    if (!ins.ok) throw new Error(await ins.text());
    const [pay] = await ins.json();

    const site = new URL(request.url).origin;
    const form = new URLSearchParams({
      mode: 'payment',
      'payment_method_types[0]': 'card',
      'payment_method_types[1]': 'pix',
      'payment_method_options[pix][expires_after_seconds]': '900',
      expires_at: String(Math.floor(Date.now() / 1000) + 1800),
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': 'brl',
      'line_items[0][price_data][unit_amount]': String(Math.round(Number(b.total_price) * 100)),
      'line_items[0][price_data][product_data][name]': 'Reserva Wanel Beach',
      'line_items[0][price_data][product_data][description]': `${b.booking_date} · ${b.start_time.slice(0, 5)}–${b.end_time.slice(0, 5)}`,
      'metadata[payment_id]': pay.id,
      'metadata[booking_id]': b.id,
      'payment_intent_data[metadata][payment_id]': pay.id,
      'payment_intent_data[metadata][booking_id]': b.id,
      success_url: `${site}/?pagamento=ok`,
      cancel_url: `${site}/?pagamento=cancelado`
    });
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST', headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form
    });
    const session = await res.json();
    if (!res.ok) throw new Error(JSON.stringify(session.error));
    await db(`/rest/v1/payments?id=eq.${pay.id}`, { method: 'PATCH', body: JSON.stringify({ provider_transaction_id: session.id }) });
    return out({ url: session.url });
  } catch (e) {
    console.error(e);
    return out({ error: 'checkout_failed' }, 500);
  }
}

// Só aceita avisos com a assinatura verdadeira do Stripe (e recentes).
async function validSignature(raw, header, secret) {
  const items = (header || '').split(',').map((s) => s.split('='));
  const t = (items.find((i) => i[0] === 't') || [])[1];
  const sigs = items.filter((i) => i[0] === 'v1').map((i) => i[1]);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${raw}`)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
  return sigs.some((s) => s.length === hex.length && [...s].reduce((d, ch, i) => d | (ch.charCodeAt(0) ^ hex.charCodeAt(i)), 0) === 0);
}

async function stripeWebhook(request, env) {
  const raw = await request.text();
  if (!(await validSignature(raw, request.headers.get('Stripe-Signature'), env.STRIPE_WEBHOOK_SECRET))) {
    return out({ error: 'invalid_signature' }, 400);
  }
  const event = JSON.parse(raw);
  const s = event.data.object;
  // Cartão: pago na hora. Pix: pago depois (async_payment_succeeded).
  const paid = (event.type === 'checkout.session.completed' && s.payment_status === 'paid') || event.type === 'checkout.session.async_payment_succeeded';
  if (!paid) return out({ ignored: true });

  try {
    const r = await fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(s.payment_intent)}?expand[]=latest_charge`, {
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` }
    });
    const pi = await r.json();
    if (!r.ok) throw new Error(JSON.stringify(pi.error));
    const d = pi.latest_charge && pi.latest_charge.payment_method_details;
    const method = d && d.type === 'pix' ? 'PIX' : d && d.card && d.card.funding === 'debit' ? 'DEBIT_CARD' : 'CREDIT_CARD';

    const rpc = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/confirm_booking_payment`, {
      method: 'POST',
      headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_payment_id: s.metadata.payment_id, p_provider: 'stripe', p_provider_transaction_id: pi.id, p_event_id: event.id, p_method: method })
    });
    if (!rpc.ok) throw new Error(await rpc.text());
    return out(await rpc.json());
  } catch (e) {
    console.error(e);
    return out({ error: 'processing_failed' }, 500);  // o Stripe tenta de novo
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === 'POST' && pathname === '/api/create-checkout') return createCheckout(request, env);
    if (request.method === 'POST' && pathname === '/api/stripe-webhook') return stripeWebhook(request, env);
    return out({ error: 'not_found' }, 404);
  }
};
