// Google Agenda : liste « Projet Asana » dans la fenêtre rapide de création et
// dans la page complète d'édition. Elle propose les projets, puis les sections
// (« Projet › Section ») des projets qui en ont au moins deux. À
// l'enregistrement, le service worker crée la tâche, dans la section choisie.
// Événement existant déjà lié (page complète, ou fenêtre de détail où le choix
// s'applique aussitôt) : la liste montre le projet (et la section) de sa tâche ;
// en choisir un autre déplace la tâche, qui n'est jamais supprimée. Une 2e
// liste, « Sous-tâche de », met la tâche en sous-tâche d'une tâche du projet.
// Toute erreur est journalisée (popup) sans jamais bloquer la page.

(() => {
  const S = CALENDAR_SELECTORS;
  const PICKER_CLASS = 'aga-asana-picker';
  // Délai avant de signaler un éditeur incomplet (le temps qu'il s'affiche).
  const REPORT_DELAY_MS = 2000;
  // Un choix fait dans la fenêtre rapide suit le passage à « Autres options ».
  const CARRY_OVER_MS = 5000;
  const LINKED_TITLE = 'Tâche liée : choisir un autre projet déplace la tâche (elle n’est jamais supprimée).';

  let session = null;
  let lastClosedSelection = null;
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

  // --- Repérage des éditeurs ---------------------------------------------

  // Visibilité sans mise en page forcée. checkVisibility() (Chrome 105+)
  // ne met à jour que les styles ; getClientRects() en secours.
  function isVisible(element) {
    if (!element) return false;
    return typeof element.checkVisibility === 'function' ? element.checkVisibility() : element.getClientRects().length > 0;
  }

  function isSaveButton(element) {
    return element.matches(S.saveButton) || S.saveButtonTexts.includes(element.textContent.trim());
  }

  function findSaveButton(root) {
    return root.querySelector(S.saveButton)
      // Texte d'abord, visibilité ensuite : un seul calcul, pour le bon bouton.
      || [...root.querySelectorAll(S.clickable)].find((element) => isSaveButton(element) && isVisible(element));
  }

  function hasEventTabs(root) {
    return [...root.querySelectorAll('[role="tab"]')]
      .some((tab) => S.eventTabTexts.includes(tab.textContent.trim()));
  }

  function findEditor() {
    const pageMatch = location.pathname.match(S.editPagePath);
    if (pageMatch) {
      const ref = pageMatch[1];
      return {
        kind: 'page',
        root: document,
        key: location.pathname,
        title: document.querySelector(S.titleInput),
        save: findSaveButton(document),
        // « duplicate » : copie d'un événement, donc un nouvel événement.
        eventRef: ref && ref !== 'duplicate' ? ref : null,
      };
    }

    for (const dialog of document.querySelectorAll(S.dialog)) {
      // Tests du DOM d'abord, visibilité ensuite (aucun calcul pour
      // une boîte de dialogue qui n'est pas un éditeur).
      const title = dialog.querySelector(S.titleInput);
      if (!title && !hasEventTabs(dialog)) {
        const details = detailsEditor(dialog);
        if (details && isVisible(dialog)) return details;
        continue;
      }
      if (!isVisible(dialog)) continue;
      return { kind: 'dialog', root: dialog, key: dialog, title, save: findSaveButton(dialog), eventRef: null };
    }
    return null;
  }

  // Fenêtre de détail d'un événement existant : la liste s'ajoute en bas de son
  // bloc, et un choix s'applique tout de suite (l'événement est déjà enregistré).
  function detailsEditor(dialog) {
    const box = dialog.querySelector(`[${S.eventIdAttribute}]`);
    const eventRef = box?.getAttribute(S.eventIdAttribute);
    if (!eventRef) return null;
    const hasEdit = [...dialog.querySelectorAll(S.clickable)]
      .some((button) => S.editEventLabels.includes(button.getAttribute('aria-label')));
    if (!hasEdit) return null;
    return { kind: 'details', root: dialog, key: `details:${eventRef}`, box, title: null, save: null, eventRef };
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

  // Fenêtre rapide : juste avant la rangée « Autres options / Enregistrer ».
  // Page complète : juste sous la rangée « titre / Enregistrer ».
  function insertionPoint(editor) {
    if (editor.kind === 'details') return { parent: editor.box, before: null };
    const ancestor = commonAncestor(editor.title, editor.save);
    if (!ancestor || ancestor === document.body || ancestor === document.documentElement) return null;
    if (editor.kind === 'dialog') {
      return { parent: ancestor, before: childContaining(ancestor, editor.save) };
    }
    return ancestor.parentElement ? { parent: ancestor.parentElement, before: ancestor.nextSibling } : null;
  }

  // Onglets Événement / Tâche / Absent du bureau : seulement dans la fenêtre
  // rapide (la page d'édition a d'autres onglets, « Détails », « Invités »).
  function isEventTypeSelected(editor) {
    if (editor.kind !== 'dialog') return true;
    const tab = editor.root.querySelector(S.selectedTab);
    return !tab || S.eventTabTexts.includes(tab.textContent.trim());
  }

  // --- Liste « Projet Asana » --------------------------------------------

  // Valeur d'une option : « projet » ou « projet/section ».
  function optionValue(projectGid, sectionGid) {
    return projectGid && sectionGid ? `${projectGid}/${sectionGid}` : projectGid || '';
  }

  function parseOptionValue(value) {
    const [projectGid, sectionGid] = (value || '').split('/');
    return { projectGid: projectGid || null, sectionGid: sectionGid || null };
  }

  function buildPicker() {
    const wrapper = document.createElement('div');
    wrapper.className = PICKER_CLASS;

    const row = document.createElement('div');
    row.className = 'aga-asana-row';
    const label = document.createElement('label');
    label.textContent = 'Projet Asana';
    const select = document.createElement('select');
    select.id = 'aga-asana-project';
    label.htmlFor = select.id;
    row.append(label, select);

    // 2e ligne : tâche parente (la tâche est alors créée en sous-tâche).
    const parentRow = document.createElement('div');
    parentRow.className = 'aga-asana-row aga-asana-parent-row';
    parentRow.hidden = true;
    const parentLabel = document.createElement('label');
    parentLabel.textContent = 'Sous-tâche de';
    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'aga-asana-search';
    search.placeholder = 'Rechercher…';
    search.setAttribute('aria-label', 'Rechercher une tâche parente');
    const parentSelect = document.createElement('select');
    parentSelect.id = 'aga-asana-parent';
    parentLabel.htmlFor = parentSelect.id;
    parentRow.append(parentLabel, search, parentSelect);
    wrapper.append(row, parentRow);

    // Les raccourcis clavier de Google Agenda ne doivent pas réagir à la liste.
    for (const element of [select, search, parentSelect]) {
      for (const type of ['keydown', 'keyup', 'keypress']) {
        element.addEventListener(type, (event) => event.stopPropagation());
      }
    }
    select.addEventListener('change', () => onProjectChange(select.value));
    parentSelect.addEventListener('change', () => onParentChange(parentSelect.value));
    search.addEventListener('input', () => filterParentOptions(parentSelect, search.value));
    return wrapper;
  }

  // --- Liste « Sous-tâche de » ---------------------------------------------

  // Tâches parentes possibles, par projet, gardées une minute.
  const PARENT_TASKS_CACHE_MS = 60 * 1000;
  const parentTasksCache = new Map();

  async function loadParentTasks(projectGid) {
    const cached = parentTasksCache.get(projectGid);
    if (cached && (cached.loading || Date.now() - cached.at < PARENT_TASKS_CACHE_MS)) return;
    parentTasksCache.set(projectGid, { ...cached, loading: true });
    try {
      const tasks = await send('getParentTasks', { projectGid });
      parentTasksCache.set(projectGid, { tasks, at: Date.now() });
    } catch (error) {
      parentTasksCache.set(projectGid, { tasks: cached?.tasks || [], at: Date.now(), failed: true });
      reportError(`Tâches du projet Asana indisponibles : ${error.message}`);
    }
    if (session?.projectGid === projectGid) renderParentRow();
  }

  function renderParentRow() {
    const row = session?.picker?.querySelector('.aga-asana-parent-row');
    if (!row) return;
    const projectSelect = session.picker.querySelector('#aga-asana-project');
    row.hidden = !session.projectGid || projectSelect.disabled;
    if (row.hidden) return;
    const select = row.querySelector('select');
    const cached = parentTasksCache.get(session.projectGid);
    const tasks = cached?.tasks || [];
    const options = [new Option(cached?.tasks ? 'Aucune (tâche normale)' : 'Chargement…', '')];
    const linked = session.linked;
    if (session.parentGid && !tasks.some((task) => task.gid === session.parentGid)) {
      const name = linked?.parentGid === session.parentGid && linked.parentName ? linked.parentName : 'Tâche parente actuelle';
      options.push(new Option(name, session.parentGid));
    }
    options.push(...tasks.map((task) => new Option(task.name, task.gid)));
    select.replaceChildren(...options);
    select.value = session.parentGid || '';
    filterParentOptions(select, row.querySelector('.aga-asana-search').value);
  }

  // Recherche : seules les tâches dont le nom contient le texte restent visibles.
  function filterParentOptions(select, text) {
    const wanted = text.trim().toLocaleLowerCase('fr');
    for (const option of select.options) {
      option.hidden = Boolean(wanted) && option.value !== '' && option.value !== select.value
        && !option.textContent.toLocaleLowerCase('fr').includes(wanted);
    }
  }

  function onParentChange(value) {
    if (!session) return;
    Object.assign(session, { parentGid: value || null, touched: true });
    if (session.kind === 'details') applyDetailsChoice();
  }

  // Le projet, puis ses sections s'il en a au moins deux (une seule section :
  // choisir le projet revient au même).
  function projectOptions(project) {
    const sections = project.sections?.length >= 2 ? project.sections : [];
    return [
      new Option(project.name, project.gid),
      ...sections.map((section) => new Option(`${project.name} › ${section.name}`, optionValue(project.gid, section.gid))),
    ];
  }

  function fillPicker(select, state) {
    const options = [];
    if (!state) {
      options.push(new Option('Chargement…', ''));
    } else if (!state.asanaConnected || !state.googleConnected) {
      options.push(new Option('Connectez Asana et Google Agenda dans l’extension', ''));
    } else {
      options.push(new Option('Aucun', ''));
      // Projet de la tâche liée absent de la liste (archivé…) : ajouté pour être affiché.
      const linked = session?.linked;
      if (linked && !state.projects.some((project) => project.gid === linked.projectGid)) {
        options.push(new Option(linked.projectName || 'Projet actuel', linked.projectGid));
      }
      const groups = new Map();
      for (const project of state.projects) {
        if (!groups.has(project.workspaceGid)) {
          const group = document.createElement('optgroup');
          group.label = project.workspaceName;
          groups.set(project.workspaceGid, group);
        }
        groups.get(project.workspaceGid).append(...projectOptions(project));
      }
      options.push(...groups.values());
    }
    select.replaceChildren(...options);
    select.disabled = !state || !state.asanaConnected || !state.googleConnected;
    select.title = session?.linked ? LINKED_TITLE : '';
    showSessionChoice(select);
    renderParentRow();
  }

  // Choix de la session ; section absente de la liste : le projet seul est affiché.
  function showSessionChoice(select) {
    const values = new Set([...select.options].map((option) => option.value));
    const wanted = [optionValue(session?.projectGid, session?.sectionGid), session?.projectGid || ''];
    select.value = wanted.find((value) => values.has(value)) ?? '';
  }

  // Liste des projets gardée pour la durée de la page : affichée tout de suite
  // à chaque ouverture, relue en arrière-plan au-delà d'une minute.
  const PROJECTS_CACHE_MS = 60 * 1000;
  let projectsCache = null;

  async function loadProjects() {
    const current = session;
    if (projectsCache) current.projectsState = projectsCache.state;
    if (projectsCache && Date.now() - projectsCache.at < PROJECTS_CACHE_MS) return;
    try {
      const state = await send('getProjectsForPicker');
      projectsCache = { state, at: Date.now() };
      current.projectsState = state;
    } catch (error) {
      if (!projectsCache) current.projectsState = { asanaConnected: false, googleConnected: false, projects: [] };
      reportError(`Liste des projets Asana indisponible : ${error.message}`);
    }
    if (session === current && current.picker) fillPicker(current.picker.querySelector('select'), current.projectsState);
  }

  // touched : choix fait par la personne, jamais remplacé par la présélection.
  function onProjectChange(value) {
    if (!session) return;
    const before = session.projectGid;
    Object.assign(session, parseOptionValue(value), { touched: true });
    // Autre projet : la tâche parente choisie n'en fait plus partie.
    if (session.projectGid !== before) session.parentGid = null;
    if (session.projectGid) loadParentTasks(session.projectGid);
    renderParentRow();
    if (session.kind === 'details') applyDetailsChoice();
  }

  // Fenêtre de détail : le choix est envoyé aussitôt. « Aucun » ou le projet
  // actuel : rien n'est envoyé (une tâche liée n'est jamais déliée).
  function applyDetailsChoice() {
    const current = session;
    if (!current.projectGid || (current.linked && keepsLinkedTarget(current))) return;
    const target = {
      projectGid: current.projectGid,
      sectionGid: current.parentGid ? null : current.sectionGid || null,
      parentGid: current.parentGid || null,
    };
    send('calendarEventSaved', {
      token: crypto.randomUUID(),
      projectGid: target.projectGid,
      sectionGid: target.sectionGid,
      parentGid: target.parentGid,
      eventRef: current.eventRef,
      savedAt: Date.now(),
      linked: Boolean(current.linked),
      // Événement déjà enregistré : lu tout de suite, sans attendre Google.
      alreadySaved: true,
    }).then(() => {
      if (session !== current) return;
      current.linked = { ...target, projectName: null, parentName: null };
      const select = current.picker?.querySelector('select');
      if (select) select.title = 'Envoyé : la tâche est créée ou déplacée dans quelques secondes.';
    }).catch((error) => reportError(`Envoi à Asana impossible : ${error.message}`));
  }

  // Événement existant : projet et section de sa tâche liée, s'il en a une. La
  // réponse arrive après l'affichage : un choix fait entre-temps est gardé.
  async function loadEventLink() {
    const current = session;
    let link;
    try {
      link = await send('getEventLink', { eventRef: current.eventRef });
    } catch (error) {
      reportError(`Lecture de la tâche liée à l’événement impossible : ${error.message}`);
      return;
    }
    if (session !== current || !link?.linked || !link.projectGid) return;
    current.linked = {
      projectGid: link.projectGid,
      sectionGid: link.sectionGid || null,
      projectName: link.projectName || null,
      parentGid: link.parentGid || null,
      parentName: link.parentName || null,
    };
    if (!current.touched) {
      Object.assign(current, { projectGid: link.projectGid, sectionGid: current.linked.sectionGid, parentGid: current.linked.parentGid });
    }
    if (current.projectGid) loadParentTasks(current.projectGid);
    if (current.picker) fillPicker(current.picker.querySelector('select'), current.projectsState);
  }

  // --- Enregistrement ------------------------------------------------------

  // Même projet que la tâche liée, avec la même section ou le projet seul.
  function keepsLinkedTarget({ projectGid, sectionGid, parentGid, linked }) {
    if ((parentGid || null) !== (linked.parentGid || null)) return false;
    return projectGid === linked.projectGid && (parentGid || !sectionGid || sectionGid === linked.sectionGid);
  }

  function onSave() {
    // Sans projet (« Aucun ») : rien n'est envoyé, une tâche liée n'est jamais déliée.
    if (!session?.projectGid || !session.picker?.isConnected) return;
    // Revérifié ici : l'onglet (Événement, Tâche…) peut avoir changé à l'instant.
    if (session.kind === 'details' || !isEventTypeSelected(session)) return;
    // Tâche liée laissée dans son projet et sa section : rien à envoyer.
    if (session.linked && keepsLinkedTarget(session)) return;
    // Un même clic peut arriver deux fois (clic + Entrée) : on filtre.
    if (session.lastSentAt && Date.now() - session.lastSentAt < 2000) return;
    session.lastSentAt = Date.now();
    // Événement existant (eventRef) : le service worker lie la tâche ou la déplace.
    send('calendarEventSaved', {
      token: session.token,
      projectGid: session.projectGid,
      sectionGid: session.parentGid ? null : session.sectionGid || null,
      parentGid: session.parentGid || null,
      eventRef: session.eventRef,
      savedAt: Date.now(),
      // Tâche déjà liée : le service worker la déplace sans attendre Google.
      linked: Boolean(session.linked),
    }).catch((error) => reportError(`Envoi à Asana impossible : ${error.message}`));
  }

  document.addEventListener('click', (event) => {
    try {
      if (!session?.projectGid || !extensionAlive()) return;
      const button = event.target.closest?.(S.clickable);
      if (button && session.root.contains(button) && isSaveButton(button)) onSave();
    } catch (error) {
      reportError(`Détection de l’enregistrement : ${error.message}`);
    }
  }, true);

  // Entrée dans le titre enregistre la fenêtre rapide.
  document.addEventListener('keydown', (event) => {
    try {
      if (event.key !== 'Enter' || event.isComposing || !session?.projectGid || session.kind !== 'dialog') return;
      if (event.target.matches?.(S.titleInput) && session.root.contains(event.target)) onSave();
    } catch (error) {
      reportError(`Détection de l’enregistrement : ${error.message}`);
    }
  }, true);

  // --- Synchronisation rapide ----------------------------------------------
  // Déplacer, enregistrer ou supprimer un événement se fait à la souris ou au
  // clavier : peu après, le service worker synchronise sans attendre son
  // alarme (au plus une demande toutes les 5 s).
  const ACTIVITY_DELAY_MS = 1500;
  const ACTIVITY_MIN_INTERVAL_MS = 5000;
  let activityTimer = null;
  let lastActivitySentAt = 0;

  function onUserActivity() {
    if (activityTimer || !extensionAlive()) return;
    const delay = Math.max(ACTIVITY_DELAY_MS, lastActivitySentAt + ACTIVITY_MIN_INTERVAL_MS - Date.now());
    activityTimer = setTimeout(() => {
      activityTimer = null;
      lastActivitySentAt = Date.now();
      if (extensionAlive()) send('calendarActivity').catch(() => {});
    }, delay);
  }

  document.addEventListener('pointerup', onUserActivity, { capture: true, passive: true });
  document.addEventListener('keyup', onUserActivity, { capture: true, passive: true });

  // --- Boucle de détection -------------------------------------------------

  function endSession() {
    // Seul un choix fait par la personne est reporté (jamais la présélection
    // d'un événement lié).
    if (session?.projectGid && session.touched) {
      lastClosedSelection = { projectGid: session.projectGid, sectionGid: session.sectionGid, parentGid: session.parentGid, token: session.token, at: Date.now() };
    }
    session = null;
  }

  function startSession(editor) {
    session = {
      ...editor,
      seenAt: Date.now(),
      picker: null,
      projectGid: null,
      sectionGid: null,
      // Tâche parente choisie (« Sous-tâche de ») : la tâche est une sous-tâche.
      parentGid: null,
      token: null,
      projectsState: null,
      // Tâche liée à l'événement ouvert : { projectGid, sectionGid, projectName }.
      linked: null,
      touched: false,
    };
    const carried = lastClosedSelection;
    lastClosedSelection = null;
    if (editor.kind === 'page' && !editor.eventRef && carried && Date.now() - carried.at < CARRY_OVER_MS) {
      Object.assign(session, { projectGid: carried.projectGid, sectionGid: carried.sectionGid, parentGid: carried.parentGid || null, token: carried.token, touched: true });
      loadParentTasks(carried.projectGid);
    } else if (editor.kind === 'details') {
      // Événement déjà enregistré : rien à préparer.
    } else {
      // Dès l'ouverture, le service worker note l'état actuel (événements
      // existants, ou date de modification de l'événement ouvert) pour
      // reconnaître ensuite l'enregistrement, même très rapide.
      session.token = crypto.randomUUID();
      send('prepareCalendarSave', { token: session.token, eventRef: session.eventRef }).catch((error) =>
        reportError(`Préparation de la tâche Asana impossible : ${error.message}`));
    }
    if (session.eventRef) loadEventLink();
    loadProjects();
  }

  function scan() {
    const editor = findEditor();
    if (!editor) {
      if (session) endSession();
      return;
    }
    if (!session || session.key !== editor.key) {
      if (session) endSession();
      startSession(editor);
    }
    Object.assign(session, { root: editor.root, title: editor.title, save: editor.save });

    const missing = editor.kind === 'details' ? []
      : [!editor.title && 'champ titre', !editor.save && 'bouton « Enregistrer »'].filter(Boolean);
    if (missing.length) {
      reportAfterDelay(`${editor.kind === 'page' ? 'Page d’édition' : 'Fenêtre de création'} : ${missing.join(' et ')} introuvable(s). Les sélecteurs de selectors.js sont à mettre à jour.`);
      return;
    }

    if (!session.picker?.isConnected) {
      const point = insertionPoint(editor);
      if (!point) {
        reportAfterDelay('Emplacement de la liste « Projet Asana » introuvable dans l’éditeur Google Agenda.');
        return;
      }
      session.picker = session.picker || buildPicker();
      point.parent.insertBefore(session.picker, point.before);
      fillPicker(session.picker.querySelector('select'), session.projectsState);
    }
    session.picker.hidden = !isEventTypeSelected(editor);
  }

  // Un éditeur incomplet n'est signalé qu'après REPORT_DELAY_MS (le temps qu'il
  // finisse de s'afficher) ; on repasse alors même si la page ne bouge plus.
  // Une seule minuterie de relance (au lieu d'une par balayage).
  let reportTimer = null;
  function reportAfterDelay(message) {
    const remaining = REPORT_DELAY_MS - (Date.now() - session.seenAt);
    if (remaining <= 0) reportError(message);
    else if (!reportTimer) reportTimer = setTimeout(() => { reportTimer = null; scheduleScan(); }, remaining + 50);
  }

  // Après une période calme (aucun balayage depuis 150 ms), le balayage part
  // avant la prochaine image : la liste apparaît avec la fenêtre, sans saut
  // 150 ms plus tard. Onglet en arrière-plan (pas d'image) : la minuterie de
  // secours prend le relais. Page qui bouge sans cesse : comme avant, un
  // balayage 150 ms après la modification.
  const SCAN_INTERVAL_MS = 150;
  let scanScheduled = false;
  // Pause après la fin d'un balayage avant d'en lancer un sans attendre : sa
  // propre durée, au plus 50 ms (un balayage long sur une grosse page n'en
  // enchaîne pas un autre aussitôt ; un balayage court ne retarde rien).
  const CALM_AFTER_SCAN_MS = 50;
  let lastScanStart = -Infinity;
  let lastScanEnd = -Infinity;

  function runScan() {
    scanScheduled = false;
    lastScanStart = performance.now();
    if (!extensionAlive()) {
      // Extension rechargée : ce script n'est plus relié à rien.
      observer.disconnect();
      return;
    }
    try {
      scan();
    } catch (error) {
      reportError(`Injection dans Google Agenda : ${error.message}`);
    } finally {
      lastScanEnd = performance.now();
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    const now = performance.now();
    const pause = Math.min(CALM_AFTER_SCAN_MS, lastScanEnd - lastScanStart);
    if (now - lastScanStart < SCAN_INTERVAL_MS || now - lastScanEnd < pause) {
      setTimeout(runScan, SCAN_INTERVAL_MS);
      return;
    }
    let done = false;
    const once = (fromFrame) => {
      if (done) return;
      done = true;
      clearTimeout(fallback);
      runScan();
      // Balayage avancé : un balayage de confirmation suit, au même moment
      // qu'avant (la page a pu finir de s'afficher sans ajouter de nœud).
      if (fromFrame) scheduleScan();
    };
    const fallback = setTimeout(() => once(false), SCAN_INTERVAL_MS);
    requestAnimationFrame(() => once(true));
  }

  const observer = new MutationObserver(scheduleScan);
  // Changement d'adresse sans changement du DOM (page d'édition) : balayage.
  window.addEventListener('popstate', scheduleScan);
  window.navigation?.addEventListener?.('currententrychange', scheduleScan);
  // aria-selected : changement d'onglet Événement / Tâche sans autre modification.
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-selected'],
  });
})();
