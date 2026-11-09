# Claude Board

Tablero local con tres columnas: **Jira**, **Mis tarjetas** y **Sesiones de Claude**.
Cada tarjeta se puede mandar a una sesión de Claude (Agent SDK) que trabaja en su propio **git worktree** (`<repo>-worktrees/<nombre>`, rama `claude/<nombre>`).

## Arranque
1. `npm install`
2. Copia `.env.example` a `.env` y rellena Jira (API token: https://id.atlassian.com/manage-profile/security/api-tokens).
3. Claude usa tu login de Claude Code o `ANTHROPIC_API_KEY`.
4. `npm start` → http://localhost:4317

## Uso
- **→ Claude** en una tarjeta: crea worktree + rama y lanza la sesión con el título/descripción como tarea.
- Clic en una sesión: ves el log en vivo (texto, herramientas, resultados), le escribes (Ctrl+Enter), la interrumpes, ves el diff del worktree o la eliminas (opcionalmente borrando worktree y rama).
- Estados: iniciando · trabajando · esperando tu respuesta · error · detenida.
- Los datos se guardan en `data.json`. Las conversaciones se reanudan con `resume` aunque reinicies el servidor.
