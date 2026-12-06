'use strict';
/* Painel do dono. A segurança real está no banco (RLS): só quem é admin consegue ler as reservas. */
const SUPABASE_URL = 'https://doxwtmocmhyuwybnzllq.supabase.co';
const SUPABASE_KEY = 'sb_publishable_QqSLkPqB5EROP8CP3cYjmw_apX59S9H';
const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const $ = (s) => document.querySelector(s);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const brl = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const iso = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const L = { pending_payment: 'Aguardando pagamento', confirmed: 'Confirmada', cancelled: 'Cancelada', expired: 'Expirada' };
let range = 'day';
$('#day').value = iso(new Date());

function show(which) {
  ['login', 'panel'].forEach((id) => { $('#' + id).hidden = id !== which; });
  $('#out').hidden = which !== 'panel';
}

async function boot() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return show('login');
  const { data: p } = await sb.from('profiles').select('role').eq('id', session.user.id).maybeSingle();
  if (!p || p.role !== 'admin') {
    await sb.auth.signOut(); show('login');
    $('#loginMsg').textContent = 'Esta conta não tem acesso ao painel.';
    return;
  }
  show('panel'); load();
}

function rowHtml(b) {
  const tel = (b.customer_phone_snapshot || '').replace(/\D/g, '');
  const wa = tel ? `https://wa.me/${tel.length <= 11 ? '55' + tel : tel}` : '';
  const active = b.status === 'pending_payment' || b.status === 'confirmed';
  return `<div class="row"><span class="t">${esc(b.start_time.slice(0, 5))}–${esc(b.end_time.slice(0, 5))}</span>
    <span class="who"><b>${esc(b.courts && b.courts.name)}</b> · ${esc(b.sports && b.sports.name)}<small>${esc(b.customer_name_snapshot || 'Cliente')}${wa ? ` · <a href="${esc(wa)}" target="_blank" rel="noopener">${esc(b.customer_phone_snapshot)}</a>` : ''}</small></span>
    <span class="st"><span class="badge ${esc(b.status)}">${esc(L[b.status] || b.status)}</span><small>${brl(Number(b.total_price))}</small></span>
    <span class="act">${active ? `<button class="x" type="button" data-cancel="${esc(b.id)}">Cancelar</button>` : ''}</span></div>`;
}

async function load() {
  const from = $('#day').value;
  const to = range === 'week' ? iso(new Date(new Date(from + 'T12:00:00').getTime() + 6 * 864e5)) : from;
  $('#list').innerHTML = '<p class="hint">Carregando…</p>';
  let q = sb.from('bookings')
    .select('id,booking_date,start_time,end_time,status,total_price,customer_name_snapshot,customer_phone_snapshot,courts(name),sports(name)')
    .gte('booking_date', from).lte('booking_date', to).order('booking_date').order('start_time');
  if (!$('#all').checked) q = q.in('status', ['pending_payment', 'confirmed']);
  const { data, error } = await q;
  if (error) { $('#list').innerHTML = '<p class="hint">Não foi possível carregar as reservas.</p>'; return; }

  const conf = data.filter((b) => b.status === 'confirmed'), pend = data.filter((b) => b.status === 'pending_payment');
  $('#stats').innerHTML =
    `<div class="stat"><b>${conf.length}</b><span>confirmadas</span></div>` +
    `<div class="stat"><b>${brl(conf.reduce((s, b) => s + Number(b.total_price), 0))}</b><span>valor confirmado</span></div>` +
    `<div class="stat"><b>${pend.length}</b><span>aguardando pagamento</span></div>`;

  if (!data.length) { $('#list').innerHTML = '<p class="hint">Nenhuma reserva neste período.</p>'; return; }
  const byDay = {};
  data.forEach((b) => (byDay[b.booking_date] = byDay[b.booking_date] || []).push(b));
  $('#list').innerHTML = Object.keys(byDay).sort().map((d) =>
    `<h2 class="day-h">${esc(new Date(d + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' }))}</h2>` + byDay[d].map(rowHtml).join('')).join('');
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#loginMsg').textContent = '';
  const { error } = await sb.auth.signInWithPassword({ email: $('#email').value.trim(), password: $('#pass').value });
  if (error) { $('#loginMsg').textContent = /not confirmed/i.test(error.message) ? 'Confirme seu e-mail antes de entrar.' : /rate limit/i.test(error.message) ? 'Muitas tentativas. Aguarde alguns minutos.' : 'E-mail ou senha incorretos.'; return; }
  boot();
});
$('#passBtn').addEventListener('click', () => {
  const p = $('#pass'), b = $('#passBtn'), show = p.type === 'password';
  p.type = show ? 'text' : 'password'; b.textContent = show ? 'Ocultar' : 'Mostrar';
  b.setAttribute('aria-pressed', show); b.setAttribute('aria-label', show ? 'Ocultar senha' : 'Mostrar senha');
});
$('#out').addEventListener('click', async () => { await sb.auth.signOut(); show('login'); });
$('#range').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  range = b.dataset.r;
  document.querySelectorAll('#range button').forEach((x) => x.classList.toggle('on', x === b));
  load();
});
const step = (n) => { $('#day').value = iso(new Date(new Date($('#day').value + 'T12:00:00').getTime() + n * (range === 'week' ? 7 : 1) * 864e5)); load(); };
$('#prev').addEventListener('click', () => step(-1));
$('#next').addEventListener('click', () => step(1));
$('#today').addEventListener('click', () => { $('#day').value = iso(new Date()); load(); });
$('#day').addEventListener('change', load);
$('#all').addEventListener('change', load);
$('#list').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-cancel]'); if (!b) return;
  if (!confirm('Cancelar esta reserva?')) return;
  const { data, error } = await sb.rpc('cancel_booking', { p_booking_id: b.dataset.cancel });
  if (error) { alert('Não foi possível cancelar.'); return; }
  if (data && data.refund_review_needed) alert('Reserva paga cancelada. Faça o reembolso no painel do Stripe.');
  load();
});
setInterval(() => { if (!$('#panel').hidden) load(); }, 60000);
boot();
