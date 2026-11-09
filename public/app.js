const $ = s => document.querySelector(s);
const api = async (url, opts = {}) => {
  const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  return r.status === 204 ? null : r.json();
};
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const CARD_STATUS = { todo: 'Por hacer', doing: 'En progreso', review: 'En revisión', done: 'Hecho' };
const STATUS = { starting: 'iniciando', running: 'trabajando', waiting: 'esperando tu respuesta', error: 'error', stopped: 'detenida' };

let jira = [], mine = [], sessions = new Map(), openId = null, config = {};

// ---------- Filtro "solo con repo" (recordado en este navegador) ----------
const onlyEligible = $('#onlyEligible');
try { onlyEligible.checked = localStorage.getItem('onlyEligible') === '1'; } catch {}
onlyEligible.onchange = () => { try { localStorage.setItem('onlyEligible', onlyEligible.checked ? '1' : '0'); } catch {} render(); };
const visible = list => onlyEligible.checked ? list.filter(c => c.eligible) : list;

// ---------- Render ----------
function sessionFor(card) { return [...sessions.values()].find(s => s.cardId === card.id); }

function cardHtml(c) {
  const s = sessionFor(c);
  const repo = (c.repos || []).map(r => `<span class="badge" title="${esc(r.path)}">📁 ${esc(r.name)}</span>`).join(' ')
    + (c.repoErrors || []).map(e => `<span class="badge warn" title="${esc(e)}">⚠ ${esc(e.split(':')[0])}</span>`).join(' ')
    || '<span class="badge">sin repo</span>';
  const canSend = c.eligible && (!s || s.status === 'stopped');
  return `<div class="card ${c.eligible ? '' : 'ineligible'}" data-id="${esc(c.id)}">
    <div class="t">${c.key ? `<span class="badge">${esc(c.key)}</span> ` : ''}${esc(c.title)}</div>
    <div class="m">${c.status ? `<span class="badge">${esc(CARD_STATUS[c.status] || c.status)}</span>` : ''} ${repo}
      ${s ? `<span class="${s.status}"><span class="dot"></span> sesión ${STATUS[s.status]}</span>` : ''}
      <span style="flex:1"></span>${canSend ? `<button data-send="${esc(c.id)}">→ Claude</button>` : ''}</div></div>`;
}

function render() {
  const j = visible(jira), m = visible(mine);
  $('#jira').innerHTML = (jiraWarn ? `<div class="empty" style="color:var(--err)">${esc(jiraWarn)}</div>` : '')
    + (j.length ? j.map(cardHtml).join('') : `<div class="empty">${jira.length ? 'Ningún issue con repo.' : jiraMsg}</div>`);
  $('#mine').innerHTML = m.length ? m.map(cardHtml).join('') : `<div class="empty">${mine.length ? 'Ninguna tarjeta con repo.' : 'Sin tarjetas. Crea una con “+ Nueva”.'}</div>`;
  const list = [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  $('#sessions').innerHTML = list.length ? list.map(s => `<div class="card ${s.status}" data-session="${s.id}">
      <div class="t">${esc(s.title)}</div>
      <div class="m"><span class="dot"></span>${STATUS[s.status]} · ${esc(s.branch)} · $${(s.costUsd || 0).toFixed(2)}</div></div>`).join('')
    : '<div class="empty">Ninguna sesión. Manda una tarjeta con “→ Claude”.</div>';
}

// ---------- Datos ----------
let jiraMsg = 'Cargando…', jiraWarn = null;
async function loadJira() {
  jiraMsg = 'Cargando…'; render();
  try {
    const r = await api('/api/jira');
    jira = r.issues; jiraWarn = r.repoFieldWarning; jiraRepoValues = r.repoValues || [];
    jiraMsg = r.configured ? 'No hay issues para tu JQL.' : 'Jira no configurado: rellena JIRA_* en .env';
  } catch (e) { jira = []; jiraMsg = 'Error de Jira: ' + e.message; }
  render();
}
async function loadAll() {
  config = await api('/api/config');
  loadRepos().catch(() => {});
  mine = await api('/api/cards');
  (await api('/api/sessions')).forEach(s => sessions.set(s.id, s));
  render(); loadJira();
}

// ---------- Tarjetas mías ----------
let editing = null;
$('#newCard').onclick = () => openCard(null);
function openCard(c) {
  editing = c; const f = $('#cardDlg form');
  f.title.value = c?.title || ''; f.description.value = c?.description || ''; f.status.value = c?.status || 'todo'; renderCardRepos([].concat(c?.repoRaw || []));
  $('#delCard').style.display = c ? '' : 'none';
  $('#cardDlg').showModal();
}
$('#cardDlg').onclose = async () => {
  const v = $('#cardDlg').returnValue, f = $('#cardDlg form');
  if (v === 'save' && f.title.value.trim()) {
    const body = { title: f.title.value.trim(), description: f.description.value, status: f.status.value,
      repoRaw: [...document.querySelectorAll('#cardRepos input:checked')].map(i => i.value) };
    await api(editing ? '/api/cards/' + editing.id : '/api/cards', { method: editing ? 'PUT' : 'POST', body });
    mine = await api('/api/cards');
  } else if (v === 'del' && editing && confirm('¿Borrar tarjeta?')) {
    await api('/api/cards/' + editing.id, { method: 'DELETE' });
    mine = mine.filter(c => c !== editing);
  }
  render();
};

// ---------- Repos locales ----------
let localRepos = [], jiraRepoValues = [];
async function loadRepos(refresh) {
  const r = await api('/api/repos' + (refresh ? '?refresh=1' : ''));
  localRepos = r.repos;
  return r;
}
function renderCardRepos(selected) {
  const names = new Set([...localRepos.map(r => r.name), ...selected]);
  $('#cardRepos').innerHTML = names.size ? [...names].map(n => {
    const missing = !localRepos.some(r => r.name === n);
    return `<label${missing ? ' style="color:var(--err)" title="no está en la carpeta de repos"' : ''}>
      <input type="checkbox" value="${esc(n)}" ${selected.includes(n) ? 'checked' : ''}> ${esc(n)}</label>`;
  }).join('') : '<span class="empty">No hay repos. Configúralos en ⚙ Repos.</span>';
}

$('#openRepos').onclick = async () => {
  const st = await api('/api/settings');
  $('#reposRoot').value = st.reposRoot || '';
  repoMapDraft = { ...st.repoMap };
  await paintRepos(false);
  $('#reposDlg').showModal();
};
let repoMapDraft = {};
async function paintRepos(refresh) {
  const r = await loadRepos(refresh);
  $('#reposErr').textContent = r.error || '';
  $('#reposCount').textContent = `Repos encontrados (${localRepos.length})`;
  $('#reposList').innerHTML = localRepos.map(x => `<span class="badge" title="${esc(x.path)}">📁 ${esc(x.name)}</span>`).join('');
  const values = [...new Set([...jiraRepoValues, ...Object.keys(repoMapDraft)])];
  $('#mapTable').innerHTML = values.length ? values.map(v => {
    const auto = jira.flatMap(c => c.repos || []).find(x => x.name === v && !repoMapDraft[v]);
    return `<tr><td>${esc(v)}</td><td><select data-map="${esc(v)}">
      <option value="">${auto ? 'Automático → ' + esc(auto.path) : '— sin asignar —'}</option>
      ${localRepos.map(x => `<option value="${esc(x.path)}" ${repoMapDraft[v] === x.path ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}
    </select></td></tr>`;
  }).join('') : '<tr><td class="empty">Cuando cargue Jira aparecerán aquí los valores del campo Repo.</td></tr>';
}
$('#mapTable').onchange = e => { if (e.target.dataset.map) repoMapDraft[e.target.dataset.map] = e.target.value; };
$('#scanRepos').onclick = async () => {
  await api('/api/settings', { method: 'PUT', body: { reposRoot: $('#reposRoot').value } });
  await paintRepos(true);
};
$('#reposDlg').onclose = async () => {
  if ($('#reposDlg').returnValue !== 'save') return;
  await api('/api/settings', { method: 'PUT', body: { reposRoot: $('#reposRoot').value, repoMap: repoMapDraft } });
  await loadRepos(true);
};

// ---------- Mandar a Claude ----------
let sending = null;
function openSend(card) {
  sending = card; const f = $('#sendDlg form');
  $('#sendTitle').textContent = (card.key ? card.key + ' · ' : '') + card.title;
  f.repo.value = card.repos.map(r => `${r.name} → ${r.path}`).join('   |   '); f.instructions.value = '';
  f.permissionMode.value = config.permissionMode || 'acceptEdits';
  $('#sendDlg').showModal();
}
$('#sendDlg').onclose = async () => {
  if ($('#sendDlg').returnValue !== 'send') return;
  const f = $('#sendDlg form');
  try {
    const s = await api('/api/sessions', { method: 'POST', body: {
      card: sending, instructions: f.instructions.value,
      permissionMode: f.permissionMode.value, model: f.model.value.trim() } });
    sessions.set(s.id, s); render(); openSession(s.id);
  } catch (e) { alert('No se pudo crear la sesión:\n' + e.message); }
};

document.addEventListener('click', e => {
  const send = e.target.closest('[data-send]');
  if (send) { e.stopPropagation(); return openSend([...jira, ...mine].find(c => c.id === send.dataset.send)); }
  const sess = e.target.closest('[data-session]');
  if (sess) return openSession(sess.dataset.session);
  const card = e.target.closest('.card[data-id]');
  if (card) {
    const c = [...jira, ...mine].find(c => c.id === card.dataset.id);
    const s = sessionFor(c);
    if (s) return openSession(s.id);
    if (c.source === 'mine') return openCard(c);
    if (c.url) window.open(c.url, '_blank');
  }
});
$('#jiraRefresh').onclick = loadJira;

// ---------- Panel de sesión ----------
function evHtml(ev) {
  switch (ev.kind) {
    case 'user': return `<div class="ev user">${esc(ev.text)}</div>`;
    case 'assistant': return `<div class="ev">${esc(ev.text)}</div>`;
    case 'tool': return `<div class="ev tool">⚙ ${esc(ev.name)} ${esc(JSON.stringify(ev.input).slice(0, 400))}</div>`;
    case 'tool_result': return `<div class="ev tool_result ${ev.error ? 'err' : ''}">${esc(ev.text.slice(0, 600))}</div>`;
    case 'result': return `<div class="ev result">${ev.ok ? '✓ Turno terminado' : '✗ ' + esc(ev.text)}</div>`;
    case 'error': return `<div class="ev error">Error: ${esc(ev.text)}</div>`;
    default: return '';
  }
}
function paintHeader() {
  const s = sessions.get(openId); if (!s) return;
  $('#dTitle').textContent = s.title;
  $('#dStatus').parentElement.className = s.status;
  $('#dMeta').textContent = `${STATUS[s.status]} · ${(s.repos || []).join(', ')} · rama ${s.branch} · ${s.worktree} · ${s.permissionMode} · $${(s.costUsd || 0).toFixed(3)}`;
  $('#dStop').disabled = s.status !== 'running';
}
async function openSession(id) {
  openId = id;
  const full = await api('/api/sessions/' + id);
  $('#log').innerHTML = full.events.map(evHtml).join('');
  $('#drawer').classList.add('open'); paintHeader();
  $('#log').scrollTop = 1e9; $('#msg').focus();
}
$('#dClose').onclick = () => { $('#drawer').classList.remove('open'); openId = null; };
$('#dStop').onclick = () => api(`/api/sessions/${openId}/interrupt`, { method: 'POST' });
$('#dDiff').onclick = async () => {
  const d = await api(`/api/sessions/${openId}/diff`);
  $('#diffOut').textContent = d.map(w => `===== ${w.name} (${w.dir}) =====\n# git status\n${w.status || '(limpio)'}\n# commits locales\n${w.log || '(ninguno)'}\n# diff sin commitear\n${w.diff || '(ninguno)'}`).join('\n\n');
  $('#diffDlg').showModal();
};
$('#dDelete').onclick = async () => {
  if (!confirm('¿Eliminar la sesión?')) return;
  const wt = confirm('¿Borrar también el worktree y su rama? (Cancelar = conservarlos)');
  await api(`/api/sessions/${openId}?removeWorktree=${wt}`, { method: 'DELETE' });
};
async function sendMsg() {
  const text = $('#msg').value.trim(); if (!text || !openId) return;
  try { await api(`/api/sessions/${openId}/message`, { method: 'POST', body: { text } }); $('#msg').value = ''; }
  catch (e) { alert(e.message); }
}
$('#send').onclick = sendMsg;
$('#msg').onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) sendMsg(); };

// ---------- Tiempo real ----------
let jiraTimer;
const es = new EventSource('/api/events');
es.onmessage = m => {
  const { type, payload } = JSON.parse(m.data);
  if (type === 'cards') { mine = payload; render(); }
  else if (type === 'jiraChanged') { clearTimeout(jiraTimer); jiraTimer = setTimeout(loadJira, 800); }
  else if (type === 'session') { sessions.set(payload.id, payload); render(); if (payload.id === openId) paintHeader(); }
  else if (type === 'removed') { sessions.delete(payload.id); if (payload.id === openId) $('#dClose').click(); render(); }
  else if (type === 'event' && payload.sessionId === openId) {
    const log = $('#log'), atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    log.insertAdjacentHTML('beforeend', evHtml(payload.ev));
    if (atEnd) log.scrollTop = 1e9;
  }
};

loadAll();
