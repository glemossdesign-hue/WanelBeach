'use strict';
/* Painel do dono (agenda). A segurança real está no banco (RLS): só administradores leem as reservas. */
const SUPABASE_URL = 'https://doxwtmocmhyuwybnzllq.supabase.co';
const SUPABASE_KEY = 'sb_publishable_QqSLkPqB5EROP8CP3cYjmw_apX59S9H';
const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

const $ = (s) => document.querySelector(s);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const brl = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = (s) => new Date(s + 'T12:00:00');
const addDays = (s, n) => iso(new Date(parse(s).getTime() + n * 864e5));
const mins = (t) => { const m = parseInt(t.slice(0, 2), 10) * 60 + parseInt(t.slice(3, 5), 10); return m === 0 ? 1440 : m; };
const L = { pending_payment: 'Aguardando pagamento', confirmed: 'Confirmada', cancelled: 'Cancelada', expired: 'Expirada' };
const MONTHS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const DN = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const H0 = 8, ROWS = 15, HP = 56;          // grade de 08h às 23h; 56px por hora
let view = 'week', focus = iso(new Date()), data = [], courts = [], loadedKey = '', firstScroll = true;

function show(which) {
  $('#login').hidden = which !== 'login'; $('#app').hidden = which !== 'app';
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
  $('#who').textContent = (session.user.email || 'A')[0].toUpperCase();
  show('app');
  const c = await sb.from('courts').select('id,name').order('name');
  courts = c.data || [];
  load(true);
}

const weekDays = () => { const s = addDays(focus, -parse(focus).getDay()); return Array.from({ length: 7 }, (_, i) => addDays(s, i)); };

async function load(force) {
  const key = focus.slice(0, 7) + $('#all').checked;
  if (!force && key === loadedKey) return render();
  const first = parse(focus.slice(0, 7) + '-01');
  const start = addDays(iso(first), -first.getDay());
  let q = sb.from('bookings')
    .select('id,booking_date,start_time,end_time,status,total_price,customer_name_snapshot,customer_phone_snapshot,court_id,courts(name),sports(name)')
    .gte('booking_date', start).lte('booking_date', addDays(start, 41)).order('booking_date').order('start_time');
  if (!$('#all').checked) q = q.in('status', ['pending_payment', 'confirmed']);
  const { data: rows, error } = await q;
  if (error) { $('#grid').innerHTML = '<p class="hint">Não foi possível carregar as reservas.</p>'; return; }
  data = rows; loadedKey = key; render();
}

function render() { renderMini(); renderBoard(); }

function renderMini() {
  const f = parse(focus), y = f.getFullYear(), m = f.getMonth(), today = iso(new Date());
  const counts = {}; data.forEach((b) => { if (b.status === 'confirmed' || b.status === 'pending_payment') counts[b.booking_date] = 1; });
  const wk = weekDays();
  let h = `<div class="mh"><b>${MONTHS[m]} ${y}</b><span><button type="button" data-m="-1" aria-label="Mês anterior">‹</button> <button type="button" data-m="1" aria-label="Próximo mês">›</button></span></div><div class="mg">`;
  h += DN.map((d) => `<i>${d[0].toUpperCase()}</i>`).join('') + '<u></u>'.repeat(new Date(y, m, 1).getDay());
  for (let d = 1, n = new Date(y, m + 1, 0).getDate(); d <= n; d++) {
    const s = `${y}-${pad(m + 1)}-${pad(d)}`;
    h += `<button type="button" data-d="${s}" class="${s === focus ? 'sel' : view === 'week' && wk.includes(s) ? 'inw' : ''}${counts[s] ? ' has' : ''}${s === today ? ' tod' : ''}">${d}</button>`;
  }
  $('#mini').innerHTML = h + '</div>';
}

function lanes(list) {
  const res = []; let cluster = [], end = 0;
  const flush = () => { const n = Math.max(...cluster.map((e) => e.lane)) + 1; cluster.forEach((e) => { e.n = n; res.push(e); }); cluster = []; };
  list.forEach((e) => {
    if (cluster.length && e.s >= end) flush();
    const used = new Set(cluster.filter((x) => x.e > e.s).map((x) => x.lane)); let l = 0; while (used.has(l)) l++;
    e.lane = l; cluster.push(e); end = Math.max(end, e.e);
  });
  if (cluster.length) flush();
  return res;
}

function renderBoard() {
  const days = weekDays(), isDay = view === 'day', today = iso(new Date());
  const cols = isDay ? (courts.length ? courts.map((c) => ({ key: c.id, label: c.name, sub: '' })) : [{ key: '', label: '—', sub: '' }])
    : days.map((s) => ({ key: s, label: DN[parse(s).getDay()], sub: String(+s.slice(8)) }));
  const fmt = (s) => parse(s).toLocaleDateString('pt-BR', { day: 'numeric', month: 'short' });
  $('#rangeTitle').textContent = isDay ? parse(focus).toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) : `${fmt(days[0])} – ${fmt(days[6])} ${days[6].slice(0, 4)}`;

  const vis = data.filter((b) => (isDay ? b.booking_date === focus : days.includes(b.booking_date)));
  const conf = vis.filter((b) => b.status === 'confirmed');
  $('#kConf').textContent = conf.length;
  $('#kVal').textContent = brl(conf.reduce((s, b) => s + Number(b.total_price), 0));
  $('#kPend').textContent = vis.filter((b) => b.status === 'pending_payment').length;

  const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
  let h = `<div class="gh" style="--n:${cols.length}"><span></span>${cols.map((c) => `<div class="ch${c.key === today ? ' today' : ''}"><small>${esc(c.label)}</small>${c.sub ? `<b>${esc(c.sub)}</b>` : ''}</div>`).join('')}</div>`;
  h += `<div class="gb" style="--n:${cols.length};--hp:${HP}px"><div class="tc">${Array.from({ length: ROWS }, (_, i) => `<span style="height:${HP}px">${pad(H0 + i)}:00</span>`).join('')}</div>`;
  cols.forEach((c) => {
    const list = vis.filter((b) => (isDay ? b.court_id === c.key : b.booking_date === c.key))
      .map((b) => ({ b, s: mins(b.start_time) === 1440 ? 0 : mins(b.start_time), e: mins(b.end_time) })).sort((a, z) => a.s - z.s);
    const todayCol = isDay ? focus === today : c.key === today;
    h += `<div class="dc">${lanes(list).map((e) => {
      const b = e.b, name = isDay ? (b.customer_name_snapshot || 'Cliente') : (b.courts && b.courts.name || '').replace(/\D/g, '') ? 'Q' + b.courts.name.replace(/\D/g, '') : (b.courts && b.courts.name) || '';
      return `<button type="button" class="ev ${esc(b.status)}" data-id="${esc(b.id)}" style="top:${(e.s - H0 * 60) / 60 * HP}px;height:${Math.max((e.e - e.s) / 60 * HP - 3, 28)}px;left:calc(${e.lane} * 100% / ${e.n} + 2px);width:calc(100% / ${e.n} - 4px)"><b>${esc(name)}</b><span>${esc(b.start_time.slice(0, 5))}–${esc(b.end_time.slice(0, 5))}</span></button>`;
    }).join('')}${todayCol && nowMin >= H0 * 60 && nowMin < (H0 + ROWS) * 60 ? `<i class="now" style="top:${(nowMin - H0 * 60) / 60 * HP}px"></i>` : ''}</div>`;
  });
  $('#grid').innerHTML = h + '</div>';
  if (firstScroll) { $('#gridwrap').scrollTop = (17 - H0) * HP; firstScroll = false; }
}

function detail(b) {
  const tel = (b.customer_phone_snapshot || '').replace(/\D/g, '');
  const wa = tel ? `https://wa.me/${tel.length <= 11 ? '55' + tel : tel}` : '';
  const active = b.status === 'pending_payment' || b.status === 'confirmed';
  $('#dBody').innerHTML = `<h3 id="dTitle">${esc(b.courts && b.courts.name)} · ${esc(b.sports && b.sports.name)}</h3>
    <div class="rows">
      <div><span>Data</span><b>${esc(parse(b.booking_date).toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long' }))}</b></div>
      <div><span>Horário</span><b>${esc(b.start_time.slice(0, 5))}–${esc(b.end_time.slice(0, 5))}</b></div>
      <div><span>Cliente</span><b>${esc(b.customer_name_snapshot || 'Cliente')}</b></div>
      <div><span>Telefone</span>${wa ? `<a href="${esc(wa)}" target="_blank" rel="noopener">${esc(b.customer_phone_snapshot)}</a>` : '—'}</div>
      <div><span>Valor</span><b>${brl(Number(b.total_price))}</b></div>
      <div><span>Situação</span><span class="badge ${esc(b.status)}">${esc(L[b.status] || b.status)}</span></div>
    </div>${active ? `<button type="button" class="danger" data-cancel="${esc(b.id)}">Cancelar reserva</button>` : ''}`;
  $('#detail').showModal();
}

/* ---- ações ---- */
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#loginMsg').textContent = '';
  const { error } = await sb.auth.signInWithPassword({ email: $('#email').value.trim(), password: $('#pass').value });
  if (error) { $('#loginMsg').textContent = /not confirmed/i.test(error.message) ? 'Confirme seu e-mail antes de entrar.' : /rate limit/i.test(error.message) ? 'Muitas tentativas. Aguarde alguns minutos.' : 'E-mail ou senha incorretos.'; return; }
  boot();
});
$('#passBtn').addEventListener('click', () => {
  const p = $('#pass'), b = $('#passBtn'), s = p.type === 'password';
  p.type = s ? 'text' : 'password'; b.textContent = s ? 'Ocultar' : 'Mostrar';
  b.setAttribute('aria-pressed', s); b.setAttribute('aria-label', s ? 'Ocultar senha' : 'Mostrar senha');
});
$('#out').addEventListener('click', async () => { await sb.auth.signOut(); show('login'); });
$('#view').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  view = b.dataset.v; document.querySelectorAll('#view button').forEach((x) => x.classList.toggle('on', x === b)); render();
});
const step = (n) => { focus = addDays(focus, n * (view === 'week' ? 7 : 1)); load(); };
$('#prev').addEventListener('click', () => step(-1));
$('#next').addEventListener('click', () => step(1));
$('#today').addEventListener('click', () => { focus = iso(new Date()); load(); });
$('#all').addEventListener('change', () => load(true));
$('#mini').addEventListener('click', (e) => {
  const d = e.target.closest('[data-d]'), m = e.target.closest('[data-m]');
  if (d) { focus = d.dataset.d; render(); }
  if (m) { const f = parse(focus), t = new Date(f.getFullYear(), f.getMonth() + Number(m.dataset.m), 1); focus = iso(new Date(t.getFullYear(), t.getMonth(), Math.min(f.getDate(), new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate()))); load(); }
});
$('#grid').addEventListener('click', (e) => { const b = e.target.closest('.ev'); if (b) detail(data.find((x) => x.id === b.dataset.id)); });
$('#dClose').addEventListener('click', () => $('#detail').close());
$('#detail').addEventListener('click', async (e) => {
  if (e.target === $('#detail')) return $('#detail').close();
  const b = e.target.closest('[data-cancel]'); if (!b) return;
  if (!confirm('Cancelar esta reserva?')) return;
  const { data: r, error } = await sb.rpc('cancel_booking', { p_booking_id: b.dataset.cancel });
  if (error) { alert('Não foi possível cancelar.'); return; }
  if (r && r.refund_review_needed) alert('Reserva paga cancelada. Faça o reembolso no painel do Mercado Pago.');
  $('#detail').close(); load(true);
});
setInterval(() => { if (!$('#app').hidden) load(true); }, 60000);
boot();
