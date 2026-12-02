'use strict';

// What this site exposes to AutoDock Connect: actions, state and events.
// Each action calls the same code as the site and /admin (no copy of the logic here).
// The protocol itself is in autodock_mesh.js.

const { createMesh } = require('./autodock_mesh');

const confirmParam = {
  type: 'boolean',
  description: 'Doit valoir true pour confirmer cette action (irréversible ou publique).',
};

function requireConfirm(params) {
  if (params.confirm !== true) throw new Error('action non confirmée : renvoie-la avec confirm: true');
}

// Settings returned/changeable through the mesh: never the secret ones (keys, tokens, password).
function settingsView(config, group) {
  return config.SETTINGS.filter((s) => !group || s.group === group).map((s) => ({
    key: s.key,
    group: s.group,
    label: s.label,
    type: s.type,
    ...(s.type === 'secret' ? { isSet: Boolean(config[s.key]) } : { value: config[s.key] }),
    ...(s.options ? { options: Object.keys(s.options) } : {}),
    ...(s.min !== undefined ? { min: s.min, max: s.max } : {}),
    source: config.source(s.key),
    ...(s.help ? { help: s.help } : {}),
  }));
}

// Waits at most `ms` for a promise: past that, the work goes on and its end is sent as an event.
function within(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => { setTimeout(() => resolve(undefined), ms).unref(); })]);
}

function createAutodockMesh({ dataDir, config, moderation, notifier, instagram, music, ads, stats, jokes }) {
  const actions = [
    {
      name: 'get_today_joke',
      description: 'Renvoie la blague du jour affichée sur le site (texte, question/réponse, source, signalements, note moyenne sur 10) et l’heure du prochain changement.',
      params: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => ({ ...(await jokes.today()), nextChangeAt: jokes.period().nextChangeAt }),
    },
    {
      name: 'get_joke_history',
      description: 'Liste les blagues des jours précédents (la plus récente d’abord) avec leur note moyenne, leurs signalements et leur lien permanent.',
      params: {
        type: 'object',
        properties: { days: { type: 'integer', minimum: 1, maximum: 400, description: 'Nombre de jours en arrière (défaut 7).' } },
        additionalProperties: false,
      },
      handler: async ({ days = 7 }) => ({ days, jokes: jokes.history(days) }),
    },
    {
      name: 'take_down_today_joke',
      description: 'Retire définitivement la blague du jour (elle ne sera plus jamais choisie), comme quand elle atteint le seuil de signalements. Par défaut une nouvelle blague la remplace tout de suite ; avec replace=false le site affiche « non disponible » jusqu’au prochain changement. Les notifications ne sont pas renvoyées et une publication Instagram déjà faite reste en ligne.',
      params: {
        type: 'object',
        properties: {
          confirm: confirmParam,
          replace: { type: 'boolean', description: 'true (défaut) : la remplacer par une nouvelle blague. false : la marquer non disponible.' },
          reason: { type: 'string', maxLength: 200, description: 'Raison, gardée dans les logs et l’événement.' },
        },
        required: ['confirm'],
        additionalProperties: false,
      },
      handler: async (params, { by }) => {
        requireConfirm(params);
        return jokes.takeDown(params.replace !== false, params.reason || `retirée via AutoDock${by ? ` par ${by}` : ''}`);
      },
    },
    {
      name: 'post_instagram_now',
      description: 'Publie tout de suite la question de la blague du jour sur Instagram (post/Reel + story selon les réglages), même si c’est déjà fait aujourd’hui (bouton « Publier maintenant » de /admin). Si la publication dure plus de 25 s, renvoie status « en cours » et l’événement instagram.posted ou instagram.failed suit.',
      params: {
        type: 'object',
        properties: { confirm: confirmParam },
        required: ['confirm'],
        additionalProperties: false,
      },
      handler: async (params) => {
        requireConfirm(params);
        if (!instagram.enabled()) throw new Error('Instagram non configuré (INSTAGRAM_ACCESS_TOKEN vide)');
        const job = instagram.postDaily({ force: true });
        job.catch(() => { /* reported by the instagram.failed event */ });
        const post = await within(job, 25e3);
        if (post === undefined) return { status: 'en cours', note: 'résultat envoyé en événement instagram.posted / instagram.failed' };
        if (post.skipped) throw new Error(`Instagram : ${post.skipped}`);
        return { status: 'publiée', permalink: post.permalink || null, story: Boolean(post.story) };
      },
    },
    {
      name: 'get_instagram_status',
      description: 'État de la publication Instagram quotidienne : activée ou non, dernière publication (date, lien), dernière story, dernière erreur, publication en cours.',
      params: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => ({ ...instagram.status(), musicTracks: music.list().map((t) => t.name) }),
    },
    {
      name: 'get_visit_stats',
      description: 'Statistiques des visites humaines (code QR, appli installée, moteurs de recherche, réseaux sociaux, liens partagés) sur les N derniers jours : totaux, détail par jour, provenances, pays, appareils, sites d’origine, applis installées.',
      params: {
        type: 'object',
        properties: { days: { type: 'integer', minimum: 1, maximum: 365, description: 'Nombre de jours, aujourd’hui compris (défaut 7).' } },
        additionalProperties: false,
      },
      handler: async ({ days = 7 }) => stats.summary(days),
    },
    {
      name: 'list_qr_codes',
      description: 'Liste les codes QR par lieu (école, commerce…) avec leur adresse, leur nombre d’étiquettes et leurs scans sur les N derniers jours, du plus scanné au moins scanné.',
      params: {
        type: 'object',
        properties: { days: { type: 'integer', minimum: 1, maximum: 365, description: 'Période des scans en jours (défaut 30).' } },
        additionalProperties: false,
      },
      handler: async ({ days = 30 }) => ({ days, qrCodes: stats.campaigns(days) }),
    },
    {
      name: 'create_qr_code',
      description: 'Crée un code QR pour un lieu (ex. le nom d’une école) : ses scans sont comptés à part. Renvoie son code et l’adresse à encoder ; le PNG, l’étiquette et l’affiche se téléchargent dans /admin → Codes QR.',
      params: {
        type: 'object',
        properties: { name: { type: 'string', minLength: 1, maxLength: 60, description: 'Nom du lieu, affiché dans /admin.' } },
        required: ['name'],
        additionalProperties: false,
      },
      handler: async ({ name }) => {
        const code = stats.createCampaign(name);
        if (!code) throw new Error('nom vide');
        return stats.campaigns(30).find((c) => c.code === code);
      },
    },
    {
      name: 'list_label_requests',
      description: 'Liste les demandes d’étiquettes faites sur la page /ads (casier, nombre d’étiquettes, nom, mot), les plus anciennes en attente d’abord.',
      params: {
        type: 'object',
        properties: { include_delivered: { type: 'boolean', description: 'Inclure aussi les demandes déjà livrées (défaut false).' } },
        additionalProperties: false,
      },
      handler: async ({ include_delivered: all = false }) => {
        const requests = ads.list({ includeDelivered: all });
        return { pending: ads.pendingCount(), pendingLabels: ads.pendingLabels(), requests };
      },
    },
    {
      name: 'set_label_request_delivered',
      description: 'Marque une demande d’étiquettes comme livrée (ou la remet en attente avec delivered=false), comme les boutons « Livré » / « Annuler » de /admin.',
      params: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^[a-f0-9]{12}$', description: 'Identifiant de la demande (voir list_label_requests).' },
          delivered: { type: 'boolean', description: 'true (défaut) : livrée. false : de nouveau en attente.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      handler: async ({ id, delivered = true }) => {
        const request = await ads.markDelivered(id, delivered);
        if (!request) throw new Error(`demande ${id} introuvable`);
        return request;
      },
    },
    {
      name: 'delete_label_request',
      description: 'Supprime définitivement une demande d’étiquettes (bouton ✕ de /admin).',
      params: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^[a-f0-9]{12}$', description: 'Identifiant de la demande (voir list_label_requests).' },
          confirm: confirmParam,
        },
        required: ['id', 'confirm'],
        additionalProperties: false,
      },
      handler: async (params) => {
        requireConfirm(params);
        if (!(await ads.remove(params.id))) throw new Error(`demande ${params.id} introuvable`);
        return { deleted: params.id };
      },
    },
    {
      name: 'get_settings',
      description: 'Renvoie les réglages du site (/admin → Réglages) : valeur actuelle, type, bornes, provenance (admin, env ou default). Les réglages secrets (clés, jetons, mot de passe) ne donnent que isSet.',
      params: {
        type: 'object',
        properties: {
          group: { type: 'string', enum: [...new Set(config.SETTINGS.map((s) => s.group))], description: 'Ne renvoyer qu’un groupe de réglages.' },
        },
        additionalProperties: false,
      },
      handler: async ({ group }) => ({ settings: settingsView(config, group) }),
    },
    {
      name: 'update_settings',
      description: 'Change un ou plusieurs réglages du site, comme /admin → Réglages (appliqués tout de suite). null remet la valeur du .env / par défaut. Les réglages secrets ne peuvent pas être changés ici. Exemple : {"settings": {"CHANGE_HOUR": 12, "INSTAGRAM_STORY": "NON"}}. Utilise get_settings pour les clés et valeurs possibles.',
      params: {
        type: 'object',
        properties: {
          settings: {
            type: 'object',
            description: 'Clé du réglage (ex. SITE_NAME, CHANGE_HOUR, INSTAGRAM_VIDEO) → nouvelle valeur (texte ou nombre), ou null pour revenir à la valeur par défaut.',
          },
        },
        required: ['settings'],
        additionalProperties: false,
      },
      handler: async ({ settings }) => {
        const byKey = new Map(config.SETTINGS.map((s) => [s.key, s]));
        const changes = {};
        for (const [key, value] of Object.entries(settings)) {
          const setting = byKey.get(key);
          if (!setting) throw new Error(`réglage inconnu : ${key}`);
          if (setting.type === 'secret') throw new Error(`${key} est secret : à changer dans /admin → Réglages`);
          if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`${key} : texte, nombre ou null attendu`);
          changes[key] = value === null ? null : String(value);
        }
        if (!Object.keys(changes).length) throw new Error('aucun réglage à changer');
        const errors = config.update(changes);
        if (errors.length) throw new Error(errors.join(' ; '));
        const restart = Object.keys(changes).filter((k) => byKey.get(k).restart);
        return {
          settings: settingsView(config).filter((s) => s.key in changes),
          ...(restart.length ? { restartNeeded: restart } : {}),
        };
      },
    },
    {
      name: 'run_diagnostics',
      description: 'Lance le diagnostic de démarrage du site : notifications push, e-mails (Resend, domaine, DMARC), vérification des blagues par IA (Groq), Instagram, /admin. Renvoie une ligne par point avec ✅ / ⚠️ / ❌. Peut prendre une dizaine de secondes.',
      params: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const [notifications, insta, jokesCheck] = await Promise.all([
          notifier.diagnose(), instagram.diagnose(), moderation.diagnose(),
        ]);
        return {
          notifications: notifications.map((l) => l.trim()),
          instagram: insta.map((l) => l.trim()),
          jokes: jokesCheck,
          admin: stats.diagnose(),
        };
      },
    },
  ];

  // Small state (well under 64 KB): what the site is showing and its key counters.
  function getState() {
    const joke = jokes.current();
    const insta = instagram.status();
    const text = joke ? (joke.setup || joke.joke) : null;
    return {
      joke: joke ? {
        date: joke.date,
        id: joke.id,
        text: text && text.length > 200 ? `${text.slice(0, 199)}…` : text,
        source: joke.source,
        unavailable: joke.unavailable,
        reports: joke.reports,
        reportThreshold: config.REPORT_THRESHOLD,
        rating: joke.rating,
      } : null,
      nextChangeAt: jokes.period().nextChangeAt,
      subscribers: notifier.counts(),
      visitsToday: stats.todayCounts(),
      labelRequestsPending: ads.pendingCount(),
      instagram: {
        enabled: insta.enabled,
        lastPost: insta.lastPost?.date || null,
        lastError: insta.lastError?.message || null,
        posting: insta.posting,
      },
      site: config.SITE_URL,
    };
  }

  return createMesh({
    name: config.SITE_NAME || 'La blague plate du jour',
    slug: 'dadjokes',
    description: 'Site « La blague plate du jour » : une nouvelle blague en français chaque jour à midi (heure de New York), envoyée par push, e-mail et publiée sur Instagram, avec stats de visites, codes QR et demandes d’étiquettes.',
    actions,
    getState,
    dataDir,
  });
}

module.exports = { createAutodockMesh };
