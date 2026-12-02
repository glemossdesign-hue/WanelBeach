// Cria o pagamento no Stripe para uma reserva pendente.
// Roda no servidor (Cloudflare Pages Functions). Chaves secretas ficam nas variáveis do projeto, nunca no site.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const out = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

export async function onRequestPost({ request, env }) {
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
