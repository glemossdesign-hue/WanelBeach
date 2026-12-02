// Recebe o aviso do Stripe ("pagamento aprovado") e confirma a reserva no banco.
// Roda no servidor (Cloudflare Pages Functions).
const out = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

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

export async function onRequestPost({ request, env }) {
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
