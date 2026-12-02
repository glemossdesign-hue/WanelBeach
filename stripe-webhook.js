// Recebe o aviso do Stripe ("pagamento aprovado") e confirma a reserva no banco. Roda no servidor (Vercel).
import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';

export const config = { api: { bodyParser: false } };

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

async function rawBody(req) {
  const parts = [];
  for await (const c of req) parts.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(parts);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  let event;
  try {
    // Só aceita avisos com assinatura verdadeira do Stripe.
    event = stripe.webhooks.constructEvent(await rawBody(req), req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch {
    return res.status(400).json({ error: 'invalid_signature' });
  }

  const s = event.data.object;
  // Cartão: pago na hora. Pix: pago depois (async_payment_succeeded).
  const paid = (event.type === 'checkout.session.completed' && s.payment_status === 'paid') || event.type === 'checkout.session.async_payment_succeeded';
  if (!paid) return res.status(200).json({ ignored: true });

  try {
    const pi = await stripe.paymentIntents.retrieve(s.payment_intent, { expand: ['latest_charge'] });
    const d = pi.latest_charge && pi.latest_charge.payment_method_details;
    const method = d && d.type === 'pix' ? 'PIX' : d && d.card && d.card.funding === 'debit' ? 'DEBIT_CARD' : 'CREDIT_CARD';
    const { data, error } = await db.rpc('confirm_booking_payment', {
      p_payment_id: s.metadata.payment_id, p_provider: 'stripe', p_provider_transaction_id: pi.id, p_event_id: event.id, p_method: method
    });
    if (error) throw error;
    return res.status(200).json(data);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'processing_failed' });
  }
}
