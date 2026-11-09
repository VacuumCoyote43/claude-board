import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { boardTools, jira, adfToText } from './tools.js';

const run = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, 'data.json');
const PORT = process.env.PORT || 4317;

// ---------- Persistencia ----------
let db = { cards: [], sessions: [] };
if (fs.existsSync(DATA_FILE)) db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
db.cards.forEach(c => { c.status ||= 'todo'; });
db.settings ||= {};
db.settings.reposRoot ||= process.env.REPOS_ROOT || '';
db.settings.repoMap ||= {}; // valor del campo Repo de Jira -> ruta local
// Las sesiones que estaban corriendo al cerrar el servidor quedan detenidas
db.sessions.forEach(s => { if (s.status === 'running') s.status = 'stopped'; });
const save = () => fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));

// ---------- SSE (eventos en vivo al navegador) ----------
const clients = new Set();
const broadcast = (type, payload) => {
  const msg = `data: ${JSON.stringify({ type, payload })}\n\n`;
  clients.forEach(res => res.write(msg));
};

// ---------- Git worktrees ----------
const slug = s => s.toLowerCase().normalize('NFD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

// Carpeta de tarea con un worktree por repo: <WORKTREES_ROOT>/<tarea>/<repo>
const WT_DIR = '_claude-worktrees';
const worktreesRoot = () => process.env.WORKTREES_ROOT
  || (db.settings.reposRoot ? path.join(db.settings.reposRoot, WT_DIR) : path.join(__dirname, 'worktrees'));

async function createWorktrees(repos, name) {
  for (const r of repos) await run('git', ['-C', r.path, 'rev-parse', '--git-dir']); // valida que sean repos
  let task = name, i = 1;
  while (fs.existsSync(path.join(worktreesRoot(), task))) task = `${name}-${++i}`;
  const taskDir = path.join(worktreesRoot(), task);
  const branch = `claude/${task}`;
  fs.mkdirSync(taskDir, { recursive: true });
  const created = [];
  try {
    for (const r of repos) {
      const dir = path.join(taskDir, path.basename(r.path));
      await run('git', ['-C', r.path, 'worktree', 'add', '-b', branch, dir]);
      created.push({ name: r.name, repo: r.path, dir, branch });
    }
  } catch (e) { await removeWorktrees(created, taskDir); throw e; }
  return { taskDir, branch, worktrees: created };
}

async function removeWorktrees(worktrees, taskDir) {
  for (const w of worktrees) {
    await run('git', ['-C', w.repo, 'worktree', 'remove', '--force', w.dir]).catch(() => {});
    await run('git', ['-C', w.repo, 'branch', '-D', w.branch]).catch(() => {});
  }
  if (taskDir) fs.rmSync(taskDir, { recursive: true, force: true });
}

// ---------- Sesiones de Claude ----------
const live = new Map(); // sessionId -> query activo

function pushEvent(s, ev) {
  ev.at = Date.now();
  s.events.push(ev);
  broadcast('event', { sessionId: s.id, ev });
}

function setStatus(s, status, extra = {}) {
  Object.assign(s, { status, ...extra, updatedAt: Date.now() });
  save();
  broadcast('session', summary(s));
}

const summary = s => { const { events, ...rest } = s; return { ...rest, eventCount: events.length }; };

async function runTurn(s, prompt) {
  if (live.has(s.id)) throw new Error('La sesión ya está trabajando');
  pushEvent(s, { kind: 'user', text: prompt });
  setStatus(s, 'running');

  const { server, allowedTools } = boardTools({ db, save, broadcast, withRepo });
  // Las herramientas MCP en proceso requieren modo de entrada en streaming
  async function* input() {
    yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: s.claudeSessionId || '' };
  }
  const card = s.cardSource === 'jira'
    ? `Tu tarjeta es el issue de Jira ${s.cardKey}. Gestiónalo con las herramientas mcp__board__jira_*.`
    : `Tu tarjeta es la tarjeta propia con id ${s.cardId}. Gestiónala con mcp__board__card_update (estados: todo, doing, review, done).`;
  const q = query({
    prompt: input(),
    options: {
      cwd: s.worktree,
      resume: s.claudeSessionId || undefined,
      permissionMode: s.permissionMode,
      model: s.model || undefined,
      mcpServers: { board: server },
      allowedTools,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: [
        `Directorio de trabajo: ${s.worktree}. Contiene un git worktree por cada repo de la tarjeta, todos en la rama ${s.branch}:`,
        ...s.worktrees.map(w => `- ${w.name}: ${w.dir} (worktree de ${w.repo})`),
        'Trabaja SOLO dentro de esos worktrees; no toques los repos originales. Haz commits en cada repo que cambies cuando termines un bloque de trabajo.',
        card,
        'Flujo: al empezar pasa la tarjeta a "en progreso"; al terminar pásala a revisión y deja un comentario/nota con un resumen, la rama y los commits. Si te bloqueas, coméntalo en la tarjeta y explica qué necesitas.',
      ].join('\n') },
      settingSources: ['project', 'user'],
    },
  });
  live.set(s.id, q);

  try {
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init') {
        s.claudeSessionId = m.session_id;
      } else if (m.type === 'assistant') {
        for (const b of m.message.content) {
          if (b.type === 'text') pushEvent(s, { kind: 'assistant', text: b.text });
          else if (b.type === 'tool_use') pushEvent(s, { kind: 'tool', name: b.name, input: b.input });
        }
      } else if (m.type === 'user' && Array.isArray(m.message?.content)) {
        for (const b of m.message.content) {
          if (b.type === 'tool_result') {
            const text = typeof b.content === 'string' ? b.content
              : (b.content || []).map(c => c.text || '').join('\n');
            pushEvent(s, { kind: 'tool_result', error: !!b.is_error, text: text.slice(0, 2000) });
          }
        }
      } else if (m.type === 'result') {
        s.costUsd = (s.costUsd || 0) + (m.total_cost_usd || 0);
        pushEvent(s, { kind: 'result', ok: m.subtype === 'success', text: m.result || m.subtype });
      }
    }
    setStatus(s, 'waiting'); // terminó el turno, espera tu respuesta
  } catch (e) {
    pushEvent(s, { kind: 'error', text: String(e.message || e) });
    setStatus(s, 'error');
  } finally {
    live.delete(s.id);
  }
}

// ---------- Repos locales ----------
// Escanea la carpeta de repos (hasta 2 niveles) y devuelve los repos git encontrados.
let repoCache = { at: 0, root: null, list: [] };
function scanRepos(force = false) {
  const root = db.settings.reposRoot;
  if (!root || !fs.existsSync(root)) return [];
  if (!force && repoCache.root === root && Date.now() - repoCache.at < 30000) return repoCache.list;
  const list = [];
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === WT_DIR || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (fs.existsSync(path.join(full, '.git'))) list.push({ name: path.relative(root, full).replace(/\\/g, '/'), path: full });
      else if (depth > 1) walk(full, depth - 1);
    }
  };
  walk(root, 2);
  list.sort((a, b) => a.name.localeCompare(b.name));
  repoCache = { at: Date.now(), root, list };
  return list;
}

// Cada valor (p.ej. "API Externa") se resuelve así:
// 1) mapeo guardado en la app (Ajustes > Repos)
// 2) repo escaneado con el mismo nombre (ignora mayúsculas, tildes, espacios y guiones)
const norm = s => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
const loose = s => norm(s).replace(/[\s_\-.]+/g, '');
const repoValues = raw => (Array.isArray(raw) ? raw : String(raw || '').split(','))
  .map(v => String(v).trim()).filter(Boolean);

function resolveOne(value) {
  const mapKey = Object.keys(db.settings.repoMap).find(k => norm(k) === norm(value));
  if (mapKey) {
    const p = db.settings.repoMap[mapKey];
    return fs.existsSync(p) ? p : { error: `${value}: la ruta asignada ya no existe (${p})` };
  }
  const repos = scanRepos();
  const hit = repos.find(r => r.name === value)
    || repos.find(r => loose(r.name) === loose(value) || loose(path.basename(r.path)) === loose(value));
  if (hit) return hit.path;
  return { error: `${value}: sin repo asignado (Ajustes > Repos)` };
}

function resolveRepos(raw) {
  const repos = [], repoErrors = [];
  for (const name of repoValues(raw)) {
    const r = resolveOne(name);
    typeof r === 'string' ? repos.push({ name, path: r }) : repoErrors.push(r.error);
  }
  // Elegible solo si tiene repos y todos se resuelven
  return { repos, repoErrors, eligible: repos.length > 0 && repoErrors.length === 0 };
}

// Saca los valores de cualquier tipo de campo de Jira (texto, select, multiselect, etiquetas, ADF)
function fieldValues(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.flatMap(fieldValues);
  if (typeof v === 'string' || typeof v === 'number') return String(v).split(',').map(x => x.trim()).filter(Boolean);
  if (v.type === 'doc') return fieldValues(adfToText(v));
  return [v.value || v.name].filter(Boolean);
}

// Busca el id del campo de Jira por nombre (JIRA_REPO_FIELD = "Repo" o "customfield_10050")
let repoFieldId;
async function getRepoFieldId() {
  const wanted = process.env.JIRA_REPO_FIELD || 'Repo';
  if (/^customfield_\d+$/.test(wanted)) return wanted;
  if (repoFieldId === undefined) {
    const fields = await jira('/rest/api/3/field');
    repoFieldId = fields.find(f => f.name.toLowerCase() === wanted.toLowerCase())?.id || null;
  }
  return repoFieldId;
}

const withRepo = c => ({ ...c, ...resolveRepos(c.repoRaw) });

// ---------- Jira ----------
async function fetchJira() {
  const { JIRA_SITE, JIRA_API_TOKEN, JIRA_JQL } = process.env;
  if (!JIRA_SITE || !JIRA_API_TOKEN) return { configured: false, issues: [] };
  const fieldId = await getRepoFieldId();
  const data = await jira('/rest/api/3/search/jql', { params: {
    jql: JIRA_JQL || 'assignee = currentUser() AND statusCategory != Done',
    fields: ['summary', 'status', 'description', 'priority', 'issuetype', fieldId].filter(Boolean).join(','),
    maxResults: '50' } });
  const values = new Set();
  data.issues.forEach(i => fieldId && fieldValues(i.fields[fieldId]).forEach(v => values.add(v)));
  return { configured: true, repoValues: [...values].sort(),
    repoFieldWarning: fieldId ? null : `No encuentro el campo "${process.env.JIRA_REPO_FIELD || 'Repo'}" en Jira`,
    issues: data.issues.map(i => withRepo({
      id: `jira:${i.key}`, source: 'jira', key: i.key,
      title: i.fields.summary,
      description: adfToText(i.fields.description).trim(),
      status: i.fields.status?.name, type: i.fields.issuetype?.name,
      repoRaw: fieldId ? fieldValues(i.fields[fieldId]) : [],
      url: `${JIRA_SITE.replace(/\/$/, '')}/browse/${i.key}`,
    })) };
}

// ---------- API ----------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

app.get('/api/config', (_, res) => res.json({
  permissionMode: process.env.PERMISSION_MODE || 'acceptEdits',
  worktreesRoot: worktreesRoot(),
}));
const cardsOut = () => db.cards.map(withRepo);

app.get('/api/settings', (_, res) => res.json(db.settings));
app.put('/api/settings', (req, res) => {
  if (req.body.reposRoot !== undefined) db.settings.reposRoot = String(req.body.reposRoot).trim();
  if (req.body.repoMap) {
    db.settings.repoMap = Object.fromEntries(Object.entries(req.body.repoMap).filter(([, v]) => v));
  }
  save(); scanRepos(true);
  broadcast('cards', cardsOut()); broadcast('jiraChanged', {});
  res.json(db.settings);
});
app.get('/api/repos', (req, res) => {
  const root = db.settings.reposRoot;
  if (!root) return res.json({ root, repos: [], error: 'Elige la carpeta de repos' });
  if (!fs.existsSync(root)) return res.json({ root, repos: [], error: `No existe ${root}` });
  res.json({ root, repos: scanRepos(req.query.refresh === '1') });
});

app.get('/api/jira', async (_, res) => {
  try { res.json(await fetchJira()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/cards', (_, res) => res.json(cardsOut()));
app.post('/api/cards', (req, res) => {
  const card = { id: randomUUID(), source: 'mine', title: req.body.title, description: req.body.description || '',
    repoRaw: req.body.repoRaw || '', status: 'todo', createdAt: Date.now() };
  db.cards.push(card); save(); broadcast('cards', cardsOut()); res.json(withRepo(card));
});
app.put('/api/cards/:id', (req, res) => {
  const c = db.cards.find(c => c.id === req.params.id);
  if (!c) return res.sendStatus(404);
  for (const k of ['title', 'description', 'status', 'repoRaw']) if (req.body[k] !== undefined) c[k] = req.body[k];
  save(); broadcast('cards', cardsOut()); res.json(withRepo(c));
});
app.delete('/api/cards/:id', (req, res) => {
  db.cards = db.cards.filter(c => c.id !== req.params.id); save(); broadcast('cards', cardsOut()); res.sendStatus(204);
});

app.get('/api/sessions', (_, res) => res.json(db.sessions.map(summary)));
app.get('/api/sessions/:id', (req, res) => {
  const s = db.sessions.find(s => s.id === req.params.id);
  s ? res.json(s) : res.sendStatus(404);
});

// Mandar una tarjeta (Jira o mía) a una nueva sesión de Claude
app.post('/api/sessions', async (req, res) => {
  const { instructions, permissionMode, model } = req.body;
  // La ruta se resuelve siempre en el servidor a partir del campo repo de la tarjeta
  const card = req.body.card.source === 'mine'
    ? db.cards.find(c => c.id === req.body.card.id) : req.body.card;
  if (!card) return res.status(404).json({ error: 'Tarjeta no encontrada' });
  const { repos, repoErrors } = resolveRepos(card.repoRaw);
  if (!repos.length && !repoErrors.length) return res.status(400).json({ error: 'La tarjeta no tiene repo: no es elegible para trabajar.' });
  if (repoErrors.length) return res.status(400).json({ error: repoErrors.join('\n') });
  if (db.sessions.some(s => s.cardId === card.id && s.status !== 'stopped'))
    return res.status(409).json({ error: 'Esta tarjeta ya tiene una sesión.' });
  try {
    const name = slug(card.key || card.title) || 'tarea';
    const { taskDir, branch, worktrees } = await createWorktrees(repos, name);
    const s = {
      id: randomUUID(), title: card.key ? `${card.key} · ${card.title}` : card.title,
      cardId: card.id, cardSource: card.source, cardKey: card.key || null,
      repos: repos.map(r => r.name), worktree: taskDir, worktrees, branch,
      permissionMode: permissionMode || process.env.PERMISSION_MODE || 'acceptEdits',
      model: model || '', status: 'starting', costUsd: 0, events: [],
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    db.sessions.push(s); save();
    broadcast('session', summary(s));
    const prompt = [
      `Tarea: ${card.title}`,
      card.key ? `Ticket Jira: ${card.key} (${card.url})` : '',
      card.description ? `\nDescripción:\n${card.description}` : '',
      instructions ? `\nInstrucciones adicionales:\n${instructions}` : '',
    ].filter(Boolean).join('\n');
    runTurn(s, prompt);
    res.json(summary(s));
  } catch (e) { res.status(400).json({ error: e.stderr || e.message }); }
});

// Escribirle a una sesión
app.post('/api/sessions/:id/message', (req, res) => {
  const s = db.sessions.find(s => s.id === req.params.id);
  if (!s) return res.sendStatus(404);
  if (live.has(s.id)) return res.status(409).json({ error: 'La sesión está trabajando; espera o interrúmpela.' });
  runTurn(s, req.body.text);
  res.json({ ok: true });
});

app.post('/api/sessions/:id/interrupt', async (req, res) => {
  const q = live.get(req.params.id);
  if (q) await q.interrupt().catch(() => {});
  res.json({ ok: true });
});

app.get('/api/sessions/:id/diff', async (req, res) => {
  const s = db.sessions.find(s => s.id === req.params.id);
  if (!s) return res.sendStatus(404);
  try {
    const out = [];
    for (const w of s.worktrees) {
      const st = await run('git', ['-C', w.dir, 'status', '--short']);
      const log = await run('git', ['-C', w.dir, 'log', '--oneline', 'HEAD', '--not', '--remotes', '-n', '20']).catch(() => ({ stdout: '' }));
      const diff = await run('git', ['-C', w.dir, 'diff', 'HEAD'], { maxBuffer: 10e6 });
      out.push({ name: w.name, dir: w.dir, status: st.stdout, log: log.stdout, diff: diff.stdout });
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/sessions/:id', async (req, res) => {
  const s = db.sessions.find(s => s.id === req.params.id);
  if (!s) return res.sendStatus(404);
  live.get(s.id)?.interrupt().catch(() => {});
  if (req.query.removeWorktree === 'true') await removeWorktrees(s.worktrees, s.worktree);
  db.sessions = db.sessions.filter(x => x.id !== s.id); save();
  broadcast('removed', { id: s.id });
  res.sendStatus(204);
});

app.listen(PORT, () => console.log(`Claude Board en http://localhost:${PORT}`));
