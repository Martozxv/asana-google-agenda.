// Asana : liste « Agenda Google » dans le panneau d'une tâche, sous
// « Échéance ». Choisir un agenda crée l'événement (ou le déplace s'il existe
// déjà) ; le service worker fait tous les appels API. Toute erreur est
// journalisée (popup) sans jamais bloquer la page.

(() => {
  const S = ASANA_SELECTORS;
  const ROW_CLASS = 'aga-asana-row';
  const REPORT_DELAY_MS = 3000;
  const PENDING_REFRESH_MS = 10000;
  const DEFAULT_LABEL_WIDTH = 170;

  let current = null; // { taskGid, row, state, seenAt, refreshTimer }
  const reportedErrors = new Set();

  function extensionAlive() {
    return Boolean(chrome.runtime?.id);
  }

  async function send(type, payload = {}) {
    const response = await chrome.runtime.sendMessage({ type, ...payload });
    if (!response?.ok) throw new Error(response?.error || 'Erreur inconnue.');
    return response.result;
  }

  function reportError(message) {
    if (reportedErrors.has(message) || !extensionAlive()) return;
    reportedErrors.add(message);
    console.warn('[Asana ↔ Google Agenda]', message);
    send('reportInjectionError', { message }).catch(() => {});
  }

  // --- Repérage -------------------------------------------------------------

  function isVisible(element) {
    return Boolean(element) && element.getClientRects().length > 0;
  }

  function gidFromUrl(patterns) {
    for (const pattern of patterns) {
      const match = location.pathname.match(pattern);
      if (match) return match[1];
    }
    return null;
  }

  function taskGidFromUrl() {
    return gidFromUrl(S.taskUrlPatterns);
  }

  // Projet affiché : le service worker le relit à chaque passage (plus rapide).
  let viewedProjectGid = null;

  function reportViewedProject() {
    const projectGid = gidFromUrl(S.projectUrlPatterns);
    if (!projectGid || projectGid === viewedProjectGid) return;
    viewedProjectGid = projectGid;
    send('asanaViewing', { projectGid }).catch(() => {});
  }

  // Une seule passe sur les nœuds texte (au lieu de deux requêtes
  // XPath sur tout le document), même règle que normalize-space(text()) :
  // premier nœud texte enfant de l'élément, espaces XML retirés aux bords et
  // regroupés à l'intérieur ; éléments renvoyés dans l'ordre du document.
  const XML_SPACES = /[\x20\t\r\n]+/g;
  const XML_EDGES = /^[\x20\t\r\n]+|[\x20\t\r\n]+$/g;
  const MAX_LABEL_SOURCE = 200;

  function firstTextChild(element) {
    for (let child = element.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) return child;
    }
    return null;
  }

  function byDocumentOrder(a, b) {
    return a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  }

  // { [libellé]: groupe } → { [groupe]: éléments visibles }
  function findLabelGroups(groups) {
    const wanted = new Map();
    for (const [group, texts] of Object.entries(groups)) for (const text of texts) wanted.set(text, group);
    const found = Object.fromEntries(Object.keys(groups).map((group) => [group, []]));
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const data = text.data;
      if (data.length > MAX_LABEL_SOURCE) continue;
      const group = wanted.get(data.replace(XML_EDGES, '').replace(XML_SPACES, ' '));
      if (!group) continue;
      const element = text.parentNode;
      if (!element || element === document.body || element.nodeType !== Node.ELEMENT_NODE || firstTextChild(element) !== text) continue;
      if (isVisible(element) && !element.closest(`.${ROW_CLASS}`)) found[group].push(element);
    }
    for (const list of Object.values(found)) list.sort(byDocumentOrder);
    return found;
  }

  function commonAncestor(a, b) {
    const ancestors = new Set();
    for (let node = a; node; node = node.parentElement) ancestors.add(node);
    for (let node = b; node; node = node.parentElement) if (ancestors.has(node)) return node;
    return null;
  }

  function childContaining(ancestor, node) {
    while (node && node.parentElement !== ancestor) node = node.parentElement;
    return node;
  }

  // Ligne « Échéance » du panneau de tâche : un autre libellé du panneau
  // (Projets, Dépendances…) est aligné à gauche avec elle, en dessous de
  // préférence. L'en-tête « Échéance » de la vue Liste n'a pas ce voisin.
  function findDueRow() {
    const { pane: paneLabels, due: dueLabels } = findLabelGroups({ due: S.dueDateLabels, pane: S.paneLabels });
    for (const due of dueLabels) {
      const dueRect = due.getBoundingClientRect();
      const aligned = paneLabels
        .filter((label) => Math.abs(label.getBoundingClientRect().left - dueRect.left) < 4)
        .sort((a, b) => {
          const below = (label) => label.getBoundingClientRect().top > dueRect.top;
          return below(b) - below(a) || Math.abs(a.getBoundingClientRect().top - dueRect.top) - Math.abs(b.getBoundingClientRect().top - dueRect.top);
        });
      for (const neighbour of aligned) {
        const container = commonAncestor(due, neighbour);
        if (!container || container === document.body || container === document.documentElement) continue;
        const row = childContaining(container, due);
        if (row && !row.contains(neighbour)) return { row, label: due };
      }
    }
    return null;
  }

  // Largeur de la colonne des libellés d'Asana, pour aligner la liste.
  function labelColumnWidth(anchor) {
    const labelLeft = anchor.label.getBoundingClientRect().left;
    const valueCell = [...anchor.row.children].find((child) => !child.contains(anchor.label) && isVisible(child));
    const width = valueCell ? valueCell.getBoundingClientRect().left - labelLeft : 0;
    return width >= 60 && width <= 400 ? width : DEFAULT_LABEL_WIDTH;
  }

  // --- Liste « Agenda Google » --------------------------------------------------

  function buildRow() {
    const row = document.createElement('div');
    row.className = ROW_CLASS;
    const label = document.createElement('label');
    label.className = 'aga-asana-label';
    label.textContent = 'Agenda Google';
    const select = document.createElement('select');
    select.className = 'aga-asana-select';
    select.id = 'aga-asana-calendar';
    label.htmlFor = select.id;
    const hint = document.createElement('span');
    hint.className = 'aga-asana-hint';
    row.append(label, select, hint);

    // Les raccourcis clavier d'Asana ne doivent pas réagir à la liste.
    for (const type of ['keydown', 'keyup', 'keypress']) {
      select.addEventListener(type, (event) => event.stopPropagation());
    }
    select.addEventListener('change', () => onCalendarChange(select.value));
    return row;
  }

  function hintFor(state) {
    if (state.linked) return 'Événement créé';
    if (state.pending && state.completed) return 'Tâche terminée : aucun événement';
    if (state.pending && !state.hasDue) return 'Créé dès qu’une échéance avec heure sera ajoutée';
    if (state.pending) return 'Création en cours…';
    return '';
  }

  function render() {
    const { row, state } = current;
    const select = row.querySelector('select');
    const hint = row.querySelector('.aga-asana-hint');
    if (!state) {
      select.replaceChildren(new Option('Chargement…', ''));
      select.disabled = true;
      hint.textContent = '';
      return;
    }
    // Projet qui a déjà la colonne « Agenda » de l'extension : c'est elle qui sert.
    row.hidden = Boolean(state.nativeField);
    if (!state.connected) {
      select.replaceChildren(new Option('Connectez Asana et Google Agenda dans l’extension', ''));
      select.disabled = true;
      hint.textContent = '';
      return;
    }
    select.replaceChildren(new Option('Aucun', ''), ...state.calendars.map((calendar) => new Option(calendar.name, calendar.id)));
    select.value = state.calendarId || '';
    select.disabled = false;
    hint.textContent = hintFor(state);
  }

  async function loadState() {
    const shown = current;
    clearTimeout(shown.refreshTimer);
    try {
      shown.state = await send('getAsanaTaskCalendar', { taskGid: shown.taskGid });
    } catch (error) {
      shown.state = null;
      reportError(`Agenda de la tâche Asana indisponible : ${error.message}`);
    }
    if (current !== shown) return;
    render();
    // En attente d'une échéance : l'état est relu tant que la tâche est ouverte.
    if (shown.state?.pending && !shown.state.completed) {
      shown.refreshTimer = setTimeout(() => {
        if (current === shown && extensionAlive()) loadState();
      }, PENDING_REFRESH_MS);
    }
  }

  async function onCalendarChange(calendarId) {
    const shown = current;
    if (!shown) return;
    const select = shown.row.querySelector('select');
    const hint = shown.row.querySelector('.aga-asana-hint');
    select.disabled = true;
    hint.textContent = 'Enregistrement…';
    try {
      shown.state = await send('setAsanaTaskCalendar', { taskGid: shown.taskGid, calendarId: calendarId || null });
      if (current === shown) render();
      if (shown.state?.pending) loadState();
    } catch (error) {
      if (current !== shown) return;
      await loadState();
      hint.textContent = error.message;
    }
  }

  // --- Synchronisation rapide ---------------------------------------------------
  // Une modification dans Asana (échéance, nom…) se fait à la souris ou au
  // clavier : peu après, le service worker synchronise sans attendre son
  // passage suivant (au plus une demande toutes les 5 s).
  const ACTIVITY_DELAY_MS = 2000;
  const ACTIVITY_MIN_INTERVAL_MS = 5000;
  let activityTimer = null;
  let lastActivitySentAt = 0;

  function onUserActivity() {
    if (activityTimer || !extensionAlive()) return;
    const delay = Math.max(ACTIVITY_DELAY_MS, lastActivitySentAt + ACTIVITY_MIN_INTERVAL_MS - Date.now());
    activityTimer = setTimeout(() => {
      activityTimer = null;
      lastActivitySentAt = Date.now();
      if (extensionAlive()) send('asanaActivity', { projectGid: gidFromUrl(S.projectUrlPatterns) }).catch(() => {});
    }, delay);
  }

  document.addEventListener('pointerup', onUserActivity, { capture: true, passive: true });
  document.addEventListener('keyup', onUserActivity, { capture: true, passive: true });

  // --- Boucle de détection -------------------------------------------------------

  // early : balayage avancé (à l'image suivante) ; le panneau finit peut-être de
  // se dessiner, il ne conclut donc pas que la ligne « Échéance » manque.
  function scan(early = false) {
    reportViewedProject();
    const taskGid = taskGidFromUrl();
    if (!taskGid) {
      if (current) {
        clearTimeout(current.refreshTimer);
        current.row.remove();
        current = null;
      }
      return;
    }
    if (!current || current.taskGid !== taskGid) {
      if (current) clearTimeout(current.refreshTimer);
      current = { taskGid, row: current?.row || buildRow(), state: null, seenAt: Date.now(), refreshTimer: null };
      render();
      loadState();
    }

    if (current.row.isConnected) return;
    // Ligne introuvable déjà signalée pour cette tâche : nouvelle
    // recherche au plus une fois par seconde (au lieu de 5 fois par seconde).
    const sinceAttempt = Date.now() - (current.lastMissAt || 0);
    if (current.reported && sinceAttempt < NOT_FOUND_RETRY_MS) {
      if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = null; scheduleScan(); }, NOT_FOUND_RETRY_MS - sinceAttempt);
      return;
    }
    const anchor = findDueRow();
    if (!anchor) {
      if (early) return;
      current.lastMissAt = Date.now();
      const remaining = REPORT_DELAY_MS - (Date.now() - current.seenAt);
      if (remaining <= 0) {
        current.reported = true;
        reportError('Panneau de tâche Asana : ligne « Échéance » introuvable. Les repères de content/asana-selectors.js sont à mettre à jour.');
      } else if (!retryTimer) {
        retryTimer = setTimeout(() => { retryTimer = null; scheduleScan(); }, remaining + 50);
      }
      return;
    }
    current.row.querySelector('.aga-asana-label').style.width = `${labelColumnWidth(anchor)}px`;
    anchor.row.after(current.row);
  }

  const NOT_FOUND_RETRY_MS = 1000;
  let retryTimer = null;
  // Après une période calme (aucun balayage depuis 200 ms), le balayage part
  // avant la prochaine image : la liste apparaît avec le panneau. Onglet en
  // arrière-plan (pas d'image) : la minuterie de secours prend le relais. Page
  // qui bouge sans cesse : comme avant, un balayage 200 ms après la modification.
  const SCAN_INTERVAL_MS = 200;
  let scanScheduled = false;
  let lastScanStart = -Infinity;

  function runScan(early = false) {
    scanScheduled = false;
    lastScanStart = performance.now();
    if (!extensionAlive()) {
      // Extension rechargée : ce script n'est plus relié à rien.
      observer.disconnect();
      return;
    }
    try {
      scan(early);
    } catch (error) {
      reportError(`Injection dans Asana : ${error.message}`);
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    if (performance.now() - lastScanStart < SCAN_INTERVAL_MS) {
      setTimeout(runScan, SCAN_INTERVAL_MS);
      return;
    }
    let done = false;
    const once = (fromFrame) => {
      if (done) return;
      done = true;
      clearTimeout(fallback);
      runScan(fromFrame);
      // Balayage avancé : un balayage de confirmation suit, au même moment
      // qu'avant (le panneau a pu finir de s'afficher sans ajouter de nœud).
      if (fromFrame) scheduleScan();
    };
    const fallback = setTimeout(() => once(false), SCAN_INTERVAL_MS);
    requestAnimationFrame(() => once(true));
  }

  // Changements faits par l'extension à l'intérieur de sa ligne (options,
  // libellés) : rien à rebalayer. Son insertion, elle, relance un balayage
  // (l'adresse de la tâche a pu changer juste après), comme avant.
  function isOwnMutation(record) {
    const row = current?.row;
    return Boolean(row) && row.contains(record.target);
  }

  const observer = new MutationObserver((records) => {
    if (records.every(isOwnMutation)) return;
    scheduleScan();
  });
  // Changement d'adresse sans changement du DOM (tâche déjà dessinée) : balayage.
  window.addEventListener('popstate', () => scheduleScan());
  window.navigation?.addEventListener?.('currententrychange', () => scheduleScan());
  observer.observe(document.documentElement, { childList: true, subtree: true });
  scheduleScan();
})();
