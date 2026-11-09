// Herramientas que reciben las sesiones de Claude para gestionar Jira y "mis tarjetas".
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const CARD_STATUSES = ['todo', 'doing', 'review', 'done'];

// ---------- Cliente Jira ----------
export async function jira(pathname, { method = 'GET', body, params } = {}) {
  const { JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN } = process.env;
  if (!JIRA_SITE || !JIRA_API_TOKEN) throw new Error('Jira no configurado (JIRA_* en .env)');
  const url = new URL(pathname, JIRA_SITE);
  Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
  const r = await fetch(url, {
    method,
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64'),
      Accept: 'application/json', 'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Jira ${r.status}: ${text.slice(0, 1000)}`);
  return text ? JSON.parse(text) : null;
}

export function adfToText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text;
  const inner = (node.content || []).map(adfToText).join('');
  return ['paragraph', 'heading', 'listItem', 'codeBlock'].includes(node.type) ? inner + '\n' : inner;
}

// Texto plano -> Atlassian Document Format (un párrafo por línea)
const toAdf = text => ({
  type: 'doc', version: 1,
  content: String(text).split('\n').map(line => ({
    type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [],
  })),
});

const ok = data => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
const fail = e => ({ content: [{ type: 'text', text: 'Error: ' + (e.message || e) }], isError: true });
const safe = fn => async args => { try { return await fn(args); } catch (e) { return fail(e); } };

// ---------- Servidor MCP en proceso ----------
// ctx: { db, save, broadcast }
export function boardTools({ db, save, broadcast, withRepo }) {
  const jiraChanged = key => broadcast('jiraChanged', { key });
  const cardsChanged = () => broadcast('cards', db.cards.map(withRepo));

  const tools = [
    // ---- Jira ----
    tool('jira_search', 'Busca issues de Jira con JQL.', {
      jql: z.string(), maxResults: z.number().int().max(100).optional(),
    }, safe(async ({ jql, maxResults }) => {
      const r = await jira('/rest/api/3/search/jql', { params: {
        jql, maxResults: String(maxResults || 20), fields: 'summary,status,assignee,priority,issuetype' } });
      return ok(r.issues.map(i => ({ key: i.key, summary: i.fields.summary, status: i.fields.status?.name,
        assignee: i.fields.assignee?.displayName, type: i.fields.issuetype?.name })));
    })),

    tool('jira_get_issue', 'Lee un issue de Jira: campos, descripción y últimos comentarios.', {
      key: z.string(),
    }, safe(async ({ key }) => {
      const i = await jira(`/rest/api/3/issue/${key}`, { params: { fields: 'summary,status,description,assignee,priority,issuetype,labels,comment' } });
      return ok({
        key: i.key, summary: i.fields.summary, status: i.fields.status?.name, type: i.fields.issuetype?.name,
        assignee: i.fields.assignee?.displayName, priority: i.fields.priority?.name, labels: i.fields.labels,
        description: adfToText(i.fields.description).trim(),
        comments: (i.fields.comment?.comments || []).slice(-10).map(c => ({ author: c.author?.displayName, body: adfToText(c.body).trim() })),
      });
    })),

    tool('jira_list_transitions', 'Lista las transiciones (cambios de estado) disponibles ahora para un issue.', {
      key: z.string(),
    }, safe(async ({ key }) => {
      const r = await jira(`/rest/api/3/issue/${key}/transitions`);
      return ok(r.transitions.map(t => ({ id: t.id, name: t.name, to: t.to?.name })));
    })),

    tool('jira_transition', 'Cambia el estado de un issue. Pasa el id de transición o el nombre del estado destino.', {
      key: z.string(), transition: z.string().describe('id de transición, nombre de transición o nombre del estado destino'),
      comment: z.string().optional(),
    }, safe(async ({ key, transition, comment }) => {
      const { transitions } = await jira(`/rest/api/3/issue/${key}/transitions`);
      const t = transitions.find(t => t.id === transition
        || t.name.toLowerCase() === transition.toLowerCase()
        || t.to?.name?.toLowerCase() === transition.toLowerCase());
      if (!t) throw new Error(`Transición "${transition}" no disponible. Opciones: ${transitions.map(t => `${t.name} -> ${t.to?.name}`).join(', ')}`);
      await jira(`/rest/api/3/issue/${key}/transitions`, { method: 'POST', body: { transition: { id: t.id } } });
      if (comment) await jira(`/rest/api/3/issue/${key}/comment`, { method: 'POST', body: { body: toAdf(comment) } });
      jiraChanged(key);
      return ok(`${key} -> ${t.to?.name || t.name}`);
    })),

    tool('jira_comment', 'Añade un comentario a un issue.', {
      key: z.string(), body: z.string(),
    }, safe(async ({ key, body }) => {
      await jira(`/rest/api/3/issue/${key}/comment`, { method: 'POST', body: { body: toAdf(body) } });
      jiraChanged(key);
      return ok('Comentario añadido');
    })),

    tool('jira_update', 'Edita campos de un issue (resumen, descripción, etiquetas o campos arbitrarios).', {
      key: z.string(), summary: z.string().optional(), description: z.string().optional(),
      labels: z.array(z.string()).optional(), fields: z.record(z.string(), z.any()).optional(),
    }, safe(async ({ key, summary, description, labels, fields }) => {
      const f = { ...(fields || {}) };
      if (summary) f.summary = summary;
      if (description !== undefined) f.description = toAdf(description);
      if (labels) f.labels = labels;
      await jira(`/rest/api/3/issue/${key}`, { method: 'PUT', body: { fields: f } });
      jiraChanged(key);
      return ok(`${key} actualizado`);
    })),

    tool('jira_assign', 'Asigna un issue. Usa "me" para asignártelo al dueño del token, o null para desasignar.', {
      key: z.string(), accountId: z.string().nullable(),
    }, safe(async ({ key, accountId }) => {
      if (accountId === 'me') accountId = (await jira('/rest/api/3/myself')).accountId;
      await jira(`/rest/api/3/issue/${key}/assignee`, { method: 'PUT', body: { accountId } });
      jiraChanged(key);
      return ok(`${key} asignado`);
    })),

    tool('jira_create_issue', 'Crea un issue en Jira.', {
      project: z.string().describe('clave del proyecto, p.ej. ABC'), summary: z.string(),
      description: z.string().optional(), issueType: z.string().default('Task'), parentKey: z.string().optional(),
    }, safe(async ({ project, summary, description, issueType, parentKey }) => {
      const fields = { project: { key: project }, summary, issuetype: { name: issueType } };
      if (description) fields.description = toAdf(description);
      if (parentKey) fields.parent = { key: parentKey };
      const r = await jira('/rest/api/3/issue', { method: 'POST', body: { fields } });
      jiraChanged(r.key);
      return ok(`Creado ${r.key}`);
    })),

    // ---- Mis tarjetas ----
    tool('cards_list', 'Lista las tarjetas propias del tablero (no Jira).', {}, safe(async () =>
      ok(db.cards.map(({ id, title, status, description, repoRaw }) => ({ id, title, status, repo: repoRaw, description }))))),

    tool('card_update', `Edita una tarjeta propia. Estados válidos: ${CARD_STATUSES.join(', ')}. "notes" se añade a la descripción.`, {
      id: z.string(), title: z.string().optional(), description: z.string().optional(),
      status: z.enum(CARD_STATUSES).optional(), notes: z.string().optional(), repo: z.string().optional(),
    }, safe(async ({ id, title, description, status, notes, repo }) => {
      const c = db.cards.find(c => c.id === id);
      if (!c) throw new Error('Tarjeta no encontrada: ' + id);
      if (repo !== undefined) c.repoRaw = repo;
      if (title) c.title = title;
      if (description !== undefined) c.description = description;
      if (status) c.status = status;
      if (notes) c.description = `${c.description || ''}\n\n— Claude (${new Date().toLocaleString()}):\n${notes}`.trim();
      save(); cardsChanged();
      return ok(c);
    })),

    tool('card_create', 'Crea una tarjeta propia en el tablero. Sin "repo" no será elegible para que una sesión trabaje en ella.', {
      title: z.string(), description: z.string().optional(), status: z.enum(CARD_STATUSES).optional(),
      repo: z.string().optional().describe('ruta absoluta o nombre de carpeta dentro de REPOS_ROOT'),
    }, safe(async ({ title, description, status, repo }) => {
      const c = { id: randomUUID(), source: 'mine', title, description: description || '', repoRaw: repo || '', status: status || 'todo', createdAt: Date.now() };
      db.cards.push(c); save(); cardsChanged();
      return ok(c);
    })),
  ];

  return {
    server: createSdkMcpServer({ name: 'board', version: '1.0.0', tools }),
    allowedTools: tools.map(t => `mcp__board__${t.name}`),
  };
}
