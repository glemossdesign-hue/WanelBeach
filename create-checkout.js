// Cria o pagamento no Stripe para uma reserva pendente. Roda no servidor (Vercel).
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  try {
    // Quem está pedindo? Confere o login direto no Supabase (nunca confia no navegador).
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    const { data: auth } = await db.auth.getUser(token);
    const uid = auth && auth.user && auth.user.id;
    if (!uid) return res.status(401).json({ error: 'not_authenticated' });

    // A reserva precisa ser do próprio cliente, estar pendente e dentro do prazo.
    const { booking_id } = req.body || {};
    const { data: b } = await db.from('bookings')
      .select('id,user_id,status,total_price,hold_expires_at,booking_date,start_time,end_time')
      .eq('id', booking_id).maybeSingle();
    if (!b || b.user_id !== uid || b.status !== 'pending_payment' || new Date(b.hold_expires_at) <= new Date()) {
      return res.status(400).json({ error: 'booking_not_payable' });
    }

    const { data: pay, error: payErr } = await db.from('payments')
      .insert({ booking_id: b.id, user_id: uid, amount: b.total_price, payment_provider: 'stripe', status: 'pending' })
      .select('id').single();
    if (payErr) throw payErr;

    const site = process.env.SITE_URL;
    const meta = { payment_id: pay.id, booking_id: b.id };
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card', 'pix'],
      payment_method_options: { pix: { expires_after_seconds: 900 } },
      expires_at: Math.floor(Date.now() / 1000) + 1800,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'brl',
          unit_amount: Math.round(Number(b.total_price) * 100),
          product_data: { name: 'Reserva Wanel Beach', description: `${b.booking_date} · ${b.start_time.slice(0, 5)}–${b.end_time.slice(0, 5)}` }
        }
      }],
      metadata: meta,
      payment_intent_data: { metadata: meta },
      success_url: `${site}/?pagamento=ok`,
      cancel_url: `${site}/?pagamento=cancelado`
    });
    await db.from('payments').update({ provider_transaction_id: session.id }).eq('id', pay.id);
    return res.status(200).json({ url: session.url });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'checkout_failed' });
  }
}
