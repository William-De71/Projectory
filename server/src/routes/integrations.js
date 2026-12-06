import { randomUUID } from 'node:crypto'
import { decode, getConfig, insertRow, setConfig } from '../db.js'
import { FORGE_LABELS, forgeAccounts, forgeContext, forgeFor, normalizeRepo } from '../sync/forges/index.js'
import { NOTIFY_EVENTS, ntfyConfig, sendNtfy } from '../sync/notify.js'
import { GH_NOTIFICATION_REASONS, ghNotificationConfig, readGithubItemEntry, syncAll } from '../sync/index.js'
import { LANGS, getLocale, saveLocale, tr } from '../i18n.js'
import { externalizeUploads } from '../uploads.js'
import { fetchPostAuthor, fetchTopic, parseTopicUrl } from '../sync/sources.js'
import { VISIBLE_ITEM } from '../visibility.js'

export function forgeError(err, owner) {
  const hint = {
    401: tr('La forge refuse le token (invalide ou expiré)'),
    403: tr("La forge refuse l'accès (droits du token insuffisants ou limite de requêtes atteinte)"),
    404: owner ? tr('Utilisateur, organisation ou groupe « {owner} » introuvable', { owner }) : tr('Ressource introuvable'),
  }[err.status]
  return hint ? tr('{hint}. Détail : {detail}', { hint, detail: err.message }) : err.message
}

const translated = (labels) => Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, tr(v)]))

const publicAccounts = (db) => forgeAccounts(db).map(({ token, ...a }) => ({ ...a, token_set: !!token }))

// Forge import / issues / accounts, ntfy and GitHub notification settings.
export default async function integrationRoutes(app, { db }) {
  // ---- Followed forum topics ----
  app.get('/projects/:id/forum-watches', async (req) =>
    db.prepare('SELECT * FROM forum_watches WHERE project_id = ? ORDER BY created_at DESC').all(Number(req.params.id)))

  app.post('/forum-watches', async (req, reply) => {
    const projectId = Number(req.body?.project_id)
    const topic = parseTopicUrl(req.body?.url)
    if (!projectId) return reply.code(400).send({ error: tr('Choisis un projet') })
    if (!topic) return reply.code(400).send({ error: tr('Lien de sujet Discourse invalide (…/t/titre/123)') })
    const existing = db.prepare('SELECT * FROM forum_watches WHERE project_id = ? AND base_url = ? AND topic_id = ?').get(projectId, topic.base_url, topic.topic_id)
    if (existing) return existing
    // Start from the current last post: only later replies are reported.
    let title = String(req.body?.title || '')
    let last = null
    try {
      const info = await fetchTopic(topic)
      title = info.title || title
      last = info.highest
    } catch { /* checked again at the next sync */ }
    const { lastInsertRowid } = db.prepare('INSERT INTO forum_watches (project_id, url, base_url, topic_id, title, last_post_number) VALUES (?, ?, ?, ?, ?, ?)')
      .run(projectId, String(req.body.url).trim(), topic.base_url, topic.topic_id, title, last)
    return reply.code(201).send(db.prepare('SELECT * FROM forum_watches WHERE id = ?').get(lastInsertRowid))
  })

  app.delete('/forum-watches/:id', async (req) => {
    db.prepare('DELETE FROM forum_watches WHERE id = ?').run(Number(req.params.id))
    return { ok: true }
  })

  const trackedRepos = (forge, url) => new Set(
    db.prepare("SELECT lower(repo) AS repo FROM projects WHERE repo != '' AND forge = ? AND (forge = 'github' OR forge_url = ?)")
      .all(forge, url || '').map((r) => r.repo)
  )

  app.get('/forges/repos', async (req, reply) => {
    const forge = req.query.forge || 'github'
    const url = forge === 'github' ? '' : String(req.query.url || '').trim()
    const owner = String(req.query.owner || '').trim()
    let result
    try {
      result = await forgeFor(db, { forge, forge_url: url }).listOwnerRepos(owner)
    } catch (err) {
      return reply.code(502).send({ error: forgeError(err, owner) })
    }
    setConfig(db, 'import', { forge, url, owner: result.owner })
    const tracked = trackedRepos(forge, url)
    return { ...result, repos: result.repos.map((r) => ({ ...r, tracked: tracked.has(r.full_name.toLowerCase()) })) }
  })

  app.get('/forges/last-import', async () => getConfig(db, 'import', {}))

  app.post('/forges/import', async (req, reply) => {
    const { forge = 'github', repos = [], category_id = null, status = 'active', track_releases = true, extra_tags = [] } = req.body || {}
    const forgeUrl = forge === 'github' ? '' : String(req.body?.forge_url || '').replace(/\/+$/, '')
    if (!repos.length) return reply.code(400).send({ error: tr('Aucun dépôt sélectionné') })
    const tracked = trackedRepos(forge, forgeUrl)
    const created = []
    let skipped = 0
    db.exec('BEGIN')
    try {
      for (const r of repos) {
        const repo = normalizeRepo(r.full_name)
        if (!repo || tracked.has(repo.toLowerCase())) { skipped++; continue }
        tracked.add(repo.toLowerCase())
        created.push(insertRow(db, 'projects', {
          name: r.name || repo.split('/').at(-1),
          description: r.description || '',
          homepage: r.homepage || '',
          tags: [...new Set([...(r.topics || []), ...extra_tags])],
          repo,
          forge,
          forge_url: forgeUrl,
          category_id,
          status: r.archived ? 'archived' : status,
          version_sources: track_releases ? [{ type: 'repo', ref: '' }] : [],
        }, ['name', 'description', 'homepage', 'tags', 'repo', 'forge', 'forge_url', 'category_id', 'status', 'version_sources']))
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    // First sync in the background; it baselines everything as read, so no notification storm.
    if (created.length && req.body?.sync !== false) syncAll(db, app.log).catch((err) => app.log.error(err))
    return { created: created.length, skipped, ids: created }
  })

  // Opens an issue on the project's forge from a tracked item and links both.
  app.post('/items/:id/issue', async (req, reply) => {
    const item = db.prepare('SELECT i.*, p.repo, p.forge, p.forge_url FROM items i JOIN projects p ON p.id = i.project_id WHERE i.id = ?').get(Number(req.params.id))
    if (!item) return reply.code(404).send({ error: tr('Élément introuvable') })
    if (!item.repo) return reply.code(400).send({ error: tr("Ce projet n'a pas de dépôt configuré") })
    if (item.issue_url) return reply.code(409).send({ error: tr('Une issue existe déjà : {url}', { url: item.issue_url }) })
    const body = [
      externalizeUploads(item.body, ntfyConfig(db).app_url),
      item.external_url && tr('Signalé ici : {url}', { url: item.external_url }),
      item.target_version && tr('Version cible : {v}', { v: item.target_version }),
    ].filter(Boolean).join('\n\n')
    let issue
    try {
      issue = await forgeFor(db, item).createIssue(normalizeRepo(item.repo), { title: item.title, body, labels: req.body?.labels })
    } catch (err) {
      return reply.code(502).send({ error: forgeError(err) })
    }
    db.prepare("UPDATE items SET issue_number = ?, issue_url = ?, updated_at = datetime('now') WHERE id = ?").run(issue.number, issue.url, item.id)
    return db.prepare('SELECT * FROM items WHERE id = ?').get(item.id)
  })

  // The other way round: follow an existing forge issue / PR as a tracked item.
  app.post('/github-items/:id/track', async (req, reply) => {
    const g = db.prepare('SELECT * FROM github_items WHERE id = ?').get(Number(req.params.id))
    if (!g) return reply.code(404).send({ error: tr('Issue introuvable') })
    const existing = db.prepare('SELECT * FROM items WHERE project_id = ? AND issue_url = ?').get(g.project_id, g.url)
    if (existing) return existing
    const id = insertRow(db, 'items', {
      project_id: g.project_id,
      kind: req.body?.kind || (g.type === 'pr' ? 'task' : 'bug'),
      priority: req.body?.priority || 'normal',
      title: String(req.body?.title || '').trim() || g.title,
      source: 'github',
      issue_number: g.type === 'issue' ? g.number : null,
      issue_url: g.url,
    }, ['project_id', 'kind', 'priority', 'title', 'source', 'issue_number', 'issue_url'])
    return reply.code(201).send(db.prepare('SELECT * FROM items WHERE id = ?').get(id))
  })

  // ---- Dependency updates (Dependabot, Renovate) ----
  app.get('/dependency-prs', async () =>
    db.prepare(
      `SELECT g.*, p.name AS project_name, p.forge FROM github_items g JOIN projects p ON p.id = g.project_id
       WHERE g.type = 'pr' AND ${VISIBLE_ITEM} AND (lower(g.author) LIKE '%dependabot%' OR lower(g.author) LIKE '%renovate%')
       ORDER BY p.name COLLATE NOCASE, g.number`
    ).all().map(decode))

  // Merges a PR on its forge. only_green: checks again, right before, that the CI
  // passed and there is no conflict.
  app.post('/github-items/:id/merge', async (req, reply) => {
    const g = db.prepare("SELECT g.*, p.repo, p.forge, p.forge_url FROM github_items g JOIN projects p ON p.id = g.project_id WHERE g.id = ? AND g.type = 'pr'").get(Number(req.params.id))
    if (!g) return reply.code(404).send({ error: tr('PR introuvable') })
    const forge = forgeFor(db, g)
    const repo = normalizeRepo(g.repo)
    if (!forge.mergePr) return reply.code(400).send({ error: tr('Fusion non prise en charge pour cette forge') })
    try {
      if (req.body?.only_green) {
        if (!forge.fetchPrState) return reply.code(409).send({ error: tr('État de la CI inconnu sur cette forge : fusionne cette PR à l’unité') })
        const state = await forge.fetchPrState(repo, g.number)
        db.prepare('UPDATE github_items SET pr_state = ? WHERE id = ?').run(JSON.stringify(state), g.id)
        if (state.ci !== 'success' || state.conflict) return reply.code(409).send({ error: tr('Pas fusionnée : CI pas au vert ou conflit'), pr_state: state })
      }
      await forge.mergePr(repo, g.number)
    } catch (err) {
      return reply.code(502).send({ error: forgeError(err) })
    }
    db.prepare('DELETE FROM github_items WHERE id = ?').run(g.id)
    readGithubItemEntry(db, { ...g, id: g.project_id }, 'pr', g.number)
    return { ok: true }
  })

  // Reply ready to post on the forum topic a fixed bug came from: greets the
  // reporter and points to the release and the issue / PR.
  app.get('/items/:id/forum-reply', async (req, reply) => {
    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(req.params.id))
    if (!item) return reply.code(404).send({ error: tr('Élément introuvable') })
    const username = item.source === 'forum' ? await fetchPostAuthor(item.external_url).catch(() => null) : null
    const milestone = item.target_version
      ? db.prepare('SELECT release_url FROM milestones WHERE project_id = ? AND version = ?').get(item.project_id, item.target_version)
      : null
    const fixed = item.target_version ? tr('C’est corrigé dans la version {v} ✅', { v: item.target_version }) : tr('C’est corrigé ✅')
    const text = [
      username ? tr('Bonjour @{user},', { user: username }) : tr('Bonjour,'),
      milestone?.release_url ? `${fixed}\n${milestone.release_url}` : fixed,
      (item.issue_url || item.pr_url) && tr('Détails : {url}', { url: item.issue_url || item.pr_url }),
      tr('Merci pour le signalement !'),
    ].filter(Boolean).join('\n\n')
    return { text, username }
  })

  // ---- Forge accounts (tokens are write-only) ----
  app.get('/settings/forges', async () => ({ accounts: publicAccounts(db), labels: FORGE_LABELS }))

  app.put('/settings/forges', async (req, reply) => {
    const previous = new Map(forgeAccounts(db).map((a) => [a.id, a]))
    const accounts = []
    for (const a of req.body?.accounts || []) {
      if (!FORGE_LABELS[a.type]) return reply.code(400).send({ error: tr('Forge inconnue : {forge}', { forge: a.type }) })
      if (a.type !== 'github' && !/^https?:\/\//.test(a.url || '')) return reply.code(400).send({ error: tr('Adresse manquante pour {forge}', { forge: FORGE_LABELS[a.type] }) })
      const id = a.id || randomUUID()
      accounts.push({
        id,
        type: a.type,
        url: a.type === 'github' ? '' : a.url.replace(/\/+$/, ''),
        label: a.label || '',
        token: a.token || previous.get(id)?.token || '',
      })
    }
    setConfig(db, 'forges', { accounts })
    return { accounts: publicAccounts(db), labels: FORGE_LABELS }
  })

  // ---- Personal GitHub notifications ----
  app.get('/settings/github-notifications', async () => ({ ...ghNotificationConfig(db), available_reasons: translated(GH_NOTIFICATION_REASONS), token_set: !!forgeContext(db, 'github').token }))

  app.put('/settings/github-notifications', async (req) => {
    const next = { ...getConfig(db, 'github_notifications') }
    for (const key of ['enabled', 'reasons']) if (key in (req.body || {})) next[key] = req.body[key]
    setConfig(db, 'github_notifications', next)
    return { ...ghNotificationConfig(db), available_reasons: translated(GH_NOTIFICATION_REASONS), token_set: !!forgeContext(db, 'github').token }
  })

  // ---- Saved filters of the bugs & tasks lists: [{ id, name, filters }] ----
  app.get('/settings/views', async () => getConfig(db, 'views', { items: [] }).items || [])

  app.put('/settings/views', async (req, reply) => {
    const items = req.body?.items
    if (!Array.isArray(items)) return reply.code(400).send({ error: tr('Liste de vues attendue') })
    const clean = items
      .filter((v) => String(v?.name || '').trim())
      .map((v) => ({ id: v.id || randomUUID(), name: String(v.name).trim().slice(0, 60), filters: v.filters || {} }))
    setConfig(db, 'views', { items: clean })
    return clean
  })

  // ---- Language (UI choice, also used for changelogs, notifications and errors) ----
  app.get('/settings/locale', async () => ({ lang: getLocale() }))

  app.put('/settings/locale', async (req, reply) => {
    if (!LANGS.includes(req.body?.lang)) return reply.code(400).send({ error: tr('Langue inconnue') })
    return { lang: saveLocale(db, req.body.lang) }
  })

  // ---- ntfy ----
  app.get('/settings/ntfy', async () => {
    const { token, ...config } = ntfyConfig(db)
    return { ...config, token_set: !!token, available_events: translated(NOTIFY_EVENTS) }
  })

  app.put('/settings/ntfy', async (req) => {
    const current = getConfig(db, 'ntfy')
    const body = req.body || {}
    const next = { ...current }
    for (const key of ['enabled', 'server', 'topic', 'events', 'app_url']) if (key in body) next[key] = body[key]
    // Remember which events existed when the choice was made (new ones default to on).
    if ('events' in body) next.known_events = Object.keys(NOTIFY_EVENTS)
    // The token is write-only: an empty field keeps it, clear_token removes it.
    if (body.token) next.token = body.token
    if (body.clear_token) delete next.token
    setConfig(db, 'ntfy', next)
    const { token, ...config } = ntfyConfig(db)
    return { ...config, token_set: !!token, available_events: translated(NOTIFY_EVENTS) }
  })

  app.post('/settings/ntfy/test', async (req, reply) => {
    try {
      await sendNtfy(ntfyConfig(db), {
        title: 'Projectory',
        message: tr('Notification de test : tout fonctionne 🎉'),
        tags: ['white_check_mark'],
      })
      return { ok: true }
    } catch (err) {
      return reply.code(400).send({ error: err.message })
    }
  })
}
