// Google Agenda : champs « Projet Asana » dans la fenêtre rapide de création,
// la page complète d'édition et la fenêtre de détail d'un événement. Projet
// (avec recherche et 5 projets « Récents » en tête ; « Aucun – ne pas créer de
// tâche » par défaut), puis, une fois un projet choisi : Section (projets à 2
// sections ou plus), Créer comme (Tâche / Sous-tâche, avec alors « Sous-tâche
// de »), Responsable, Durée estimée, L&M Priorité. À l'enregistrement, le service
// worker crée la tâche et renvoie le résultat (message « Tâche créée » dans la
// page). Événement existant déjà lié (page complète, ou fenêtre de détail où le
// choix s'applique aussitôt) : « Tâche liée : <nom> » ; un autre projet déplace
// la tâche, qui n'est jamais supprimée ; « Marquer terminée » dans la fenêtre
// de détail. Toute erreur est journalisée (popup) sans jamais bloquer la page.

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
    // « Absent du bureau », « Besoin de concentration », « Emplacement de travail » : jamais de champs.
    const text = [...box.children].filter((child) => !child.classList.contains(PICKER_CLASS)).map((child) => child.textContent).join(' ');
    if (S.hiddenEventTypeTexts.some((label) => text.includes(label))) return null;
    return { kind: 'details', root: dialog, key: `details:${eventRef}`, box, title: null, save: null, eventRef };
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

  // Onglets Événement / Tâche / Absent du bureau : la fenêtre rapide n'offre
  // la liste que pour « Événement » ; partout, jamais pour « Absent du
  // bureau », « Besoin de concentration », « Emplacement de travail » (la page
  // d'édition a d'autres onglets, « Détails », « Invités », sans effet).
  function isEventTypeSelected(editor) {
    const tabs = [...editor.root.querySelectorAll(S.selectedTab)].map((tab) => tab.textContent.trim());
    if (tabs.some((text) => S.hiddenEventTypeTexts.includes(text))) return false;
    return editor.kind !== 'dialog' || !tabs.length || S.eventTabTexts.includes(tabs[0]);
  }

  // --- Liste « Projet Asana » --------------------------------------------

  // Option « Inchangé » des listes d'un événement déjà lié (rien n'est envoyé).
  const KEEP = 'keep';

  function addRow(wrapper, className, labelText, ...controls) {
    const row = document.createElement('div');
    row.className = `aga-asana-row ${className}`;
    row.hidden = true;
    const label = document.createElement('label');
    label.textContent = labelText;
    label.htmlFor = controls.at(-1).id;
    row.append(label, ...controls);
    wrapper.append(row);
    return row;
  }

  function control(tag, id, attributes = {}) {
    const element = Object.assign(document.createElement(tag), attributes);
    if (id) element.id = id;
    return element;
  }

  function searchInput(ariaLabel) {
    const search = control('input', null, { type: 'search', className: 'aga-asana-search', placeholder: 'Rechercher…' });
    search.setAttribute('aria-label', ariaLabel);
    return search;
  }

  function buildPicker() {
    const wrapper = document.createElement('div');
    wrapper.className = PICKER_CLASS;

    // Événement déjà lié : « Tâche liée : <nom> » (et « Marquer terminée »).
    const linkedRow = document.createElement('div');
    linkedRow.className = 'aga-asana-row aga-asana-linked-row';
    linkedRow.hidden = true;
    wrapper.append(linkedRow);

    const projectSearch = searchInput('Rechercher un projet Asana');
    const select = control('select', 'aga-asana-project');
    addRow(wrapper, 'aga-asana-project-row', 'Projet Asana', projectSearch, select).hidden = false;
    const sectionSelect = control('select', 'aga-asana-section');
    addRow(wrapper, 'aga-asana-section-row', 'Section', sectionSelect);
    const kindSelect = control('select', 'aga-asana-kind');
    kindSelect.append(new Option('Tâche', 'task'), new Option('Sous-tâche', 'subtask'));
    addRow(wrapper, 'aga-asana-kind-row', 'Créer comme', kindSelect);
    // Tâche parente (la tâche est alors créée en sous-tâche).
    const search = searchInput('Rechercher une tâche parente');
    const parentSelect = control('select', 'aga-asana-parent');
    addRow(wrapper, 'aga-asana-parent-row', 'Sous-tâche de', search, parentSelect);
    const assigneeSelect = control('select', 'aga-asana-assignee');
    addRow(wrapper, 'aga-asana-assignee-row', 'Responsable', assigneeSelect);
    const estimateInput = control('input', 'aga-asana-estimate', { type: 'number', min: '0', max: '10000', step: '0.25', className: 'aga-asana-estimate' });
    addRow(wrapper, 'aga-asana-estimate-row', 'Durée estimée (h)', estimateInput);
    const prioritySelect = control('select', 'aga-asana-priority');
    addRow(wrapper, 'aga-asana-priority-row', 'L&M Priorité', prioritySelect);

    // Les raccourcis clavier de Google Agenda ne doivent pas réagir à la liste.
    for (const element of [projectSearch, select, sectionSelect, kindSelect, search, parentSelect, assigneeSelect, estimateInput, prioritySelect]) {
      for (const type of ['keydown', 'keyup', 'keypress']) {
        element.addEventListener(type, (event) => event.stopPropagation());
      }
    }
    select.addEventListener('change', () => onProjectChange(select.value));
    sectionSelect.addEventListener('change', () => onSectionChange(sectionSelect.value));
    kindSelect.addEventListener('change', () => onKindChange(kindSelect.value));
    parentSelect.addEventListener('change', () => onParentChange(parentSelect.value));
    projectSearch.addEventListener('input', () => filterOptions(select, projectSearch.value));
    // Préparation dès la première interaction avec la liste : un enregistrement très rapide est quand même reconnu.
    for (const element of [select, projectSearch]) {
      for (const type of ['focus', 'pointerdown']) element.addEventListener(type, () => { if (session) prepareSave(session); });
    }
    search.addEventListener('input', () => filterOptions(parentSelect, search.value));
    assigneeSelect.addEventListener('change', () => onFieldChange('assignee', assigneeSelect.value === KEEP ? KEEP : assigneeSelect.value || null));
    prioritySelect.addEventListener('change', () => onFieldChange('priority', prioritySelect.value === KEEP ? KEEP : prioritySelect.value || null));
    // Vide : la durée de l'événement (nouvel événement) ou rien à changer (déjà lié).
    estimateInput.addEventListener('input', () => {
      const hours = estimateInput.valueAsNumber;
      onFieldChange('estimate', Number.isFinite(hours) && hours >= 0 && hours <= 10000 ? hours : null, false);
    });
    // Fenêtre de détail : envoyée en quittant le champ, pas à chaque pas de flèche.
    estimateInput.addEventListener('blur', () => { if (session?.kind === 'details' && session.fieldsTouched.has('estimate')) applyDetailsChoice(); });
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
    const kindRow = session.picker.querySelector('.aga-asana-kind-row');
    kindRow.hidden = !session.projectGid || projectSelect.disabled;
    kindRow.querySelector('select').value = session.asSubtask ? 'subtask' : 'task';
    // « Sous-tâche de » seulement avec « Créer comme : Sous-tâche ».
    row.hidden = kindRow.hidden || !session.asSubtask;
    if (row.hidden) return;
    const select = row.querySelector('select');
    const cached = parentTasksCache.get(session.projectGid);
    const tasks = cached?.tasks || [];
    const options = [new Option(cached?.tasks ? 'Choisir une tâche parente' : 'Chargement…', '')];
    const linked = session.linked;
    if (session.parentGid && !tasks.some((task) => task.gid === session.parentGid)) {
      const name = linked?.parentGid === session.parentGid && linked.parentName ? linked.parentName : 'Tâche parente actuelle';
      options.push(new Option(name, session.parentGid));
    }
    options.push(...tasks.map((task) => new Option(task.name, task.gid)));
    select.replaceChildren(...options);
    select.value = session.parentGid || '';
    filterOptions(select, row.querySelector('.aga-asana-search').value);
  }

  // Recherche : seules les options dont le nom contient le texte restent
  // visibles (groupe d'espace masqué s'il n'en reste aucune).
  function filterOptions(select, text) {
    const wanted = text.trim().toLocaleLowerCase('fr');
    for (const option of select.options) {
      option.hidden = Boolean(wanted) && option.value !== '' && option.value !== select.value
        && !option.textContent.toLocaleLowerCase('fr').includes(wanted);
    }
    for (const group of select.querySelectorAll('optgroup')) {
      group.hidden = ![...group.children].some((option) => !option.hidden);
    }
  }

  function onParentChange(value) {
    if (!session) return;
    Object.assign(session, { parentGid: value || null, touched: true });
    if (session.kind === 'details') applyDetailsChoice();
  }

  // Retour à « Tâche » : plus de tâche parente (une sous-tâche liée redevient une tâche).
  function onKindChange(value) {
    if (!session) return;
    session.asSubtask = value === 'subtask';
    const hadParent = !session.asSubtask && Boolean(session.parentGid);
    if (hadParent) Object.assign(session, { parentGid: null, touched: true });
    renderParentRow();
    if (hadParent && session.kind === 'details') applyDetailsChoice();
  }

  function onSectionChange(value) {
    if (!session) return;
    Object.assign(session, { sectionGid: value || null, touched: true });
    if (session.kind === 'details') applyDetailsChoice();
  }

  // Responsable, durée, priorité : seule une valeur changée par la personne est
  // envoyée (« Inchangé » : plus rien à envoyer pour ce champ).
  function onFieldChange(field, value, apply = true) {
    if (!session) return;
    if (value === KEEP) session.fieldsTouched.delete(field);
    else session.fieldsTouched.add(field);
    session.fields[field] = value === KEEP ? null : value;
    if (apply && session.kind === 'details') applyDetailsChoice();
  }

  function fillPicker(select, state) {
    const options = [];
    if (!state) {
      options.push(new Option('Chargement…', ''));
    } else if (!state.asanaConnected || !state.googleConnected) {
      options.push(new Option('Connectez Asana et Google Agenda dans l’extension', ''));
    } else {
      // Jamais de projet présélectionné pour un nouvel événement.
      options.push(new Option('Aucun – ne pas créer de tâche', ''));
      // Projet de la tâche liée absent de la liste (archivé…) : ajouté pour être affiché.
      const linked = session?.linked;
      if (linked?.projectGid && !state.projects.some((project) => project.gid === linked.projectGid)) {
        options.push(new Option(linked.projectName || 'Projet actuel', linked.projectGid));
      }
      // Récents : listés en tête (en plus de leur espace), jamais présélectionnés.
      const recent = recentProjectGids.map((gid) => state.projects.find((project) => project.gid === gid)).filter(Boolean);
      if (recent.length) {
        const group = document.createElement('optgroup');
        group.label = 'Récents';
        group.append(...recent.map((project) => new Option(project.name, project.gid)));
        options.push(group);
      }
      const groups = new Map();
      for (const project of state.projects) {
        if (!groups.has(project.workspaceGid)) {
          const group = document.createElement('optgroup');
          group.label = project.workspaceName;
          groups.set(project.workspaceGid, group);
        }
        groups.get(project.workspaceGid).append(new Option(project.name, project.gid));
      }
      options.push(...groups.values());
    }
    select.replaceChildren(...options);
    select.disabled = !state || !state.asanaConnected || !state.googleConnected;
    select.title = session?.linked ? LINKED_TITLE : '';
    select.value = [...select.options].some((option) => option.value === session?.projectGid) ? session.projectGid : '';
    filterOptions(select, session?.picker?.querySelector('.aga-asana-project-row .aga-asana-search')?.value || '');
    renderParentRow();
    renderFields();
    renderLinkedRow();
  }

  // --- Section, Responsable, Durée estimée, L&M Priorité --------------------

  // Membres et options de priorité par projet (getPickerOptions), gardés une
  // minute comme les tâches parentes (les anciens restent affichés pendant la
  // relecture). Renvoie la promesse de chargement.
  const pickerOptionsCache = new Map();

  function loadPickerOptions(projectGid) {
    const cached = pickerOptionsCache.get(projectGid);
    if (!cached || Date.now() - cached.at >= PARENT_TASKS_CACHE_MS) {
      const entry = { value: cached?.value, at: Infinity };
      entry.promise = send('getPickerOptions', { projectGid }).then((value) => {
        Object.assign(entry, { value, at: Date.now() });
      }, (error) => {
        // Relecture en échec : les anciennes options restent (relues au prochain choix).
        if (pickerOptionsCache.get(projectGid) === entry) {
          if (cached) pickerOptionsCache.set(projectGid, cached);
          else pickerOptionsCache.delete(projectGid);
        }
        reportError(`Responsables et priorités Asana indisponibles : ${error.message}`);
      }).then(() => { if (session?.projectGid === projectGid) renderFields(); });
      pickerOptionsCache.set(projectGid, entry);
    }
    return pickerOptionsCache.get(projectGid).promise;
  }

  // « Nom — courriel » ; le courriel seul si le nom manque ou est le courriel.
  function memberLabel({ name, email }) {
    if (!email) return name;
    return !name || name.toLowerCase() === email.toLowerCase() ? email : `${name} — ${email}`;
  }

  function fillSelect(select, options, value) {
    select.replaceChildren(...options);
    select.value = [...select.options].some((option) => option.value === value) ? value : select.options[0]?.value ?? '';
  }

  // Champs affichés seulement quand un projet est choisi. Événement déjà lié :
  // « Inchangé » tant que rien n'est choisi (aucune valeur préremplie).
  function renderFields() {
    const picker = session?.picker;
    if (!picker) return;
    const row = (name) => picker.querySelector(`.aga-asana-${name}-row`);
    const show = Boolean(session.projectGid) && !picker.querySelector('#aga-asana-project').disabled;

    const project = session.projectsState?.projects?.find((candidate) => candidate.gid === session.projectGid);
    const sections = project?.sections?.length >= 2 ? project.sections : [];
    row('section').hidden = !show || !sections.length;
    if (!row('section').hidden) {
      fillSelect(row('section').querySelector('select'),
        [new Option('Aucune', ''), ...sections.map((section) => new Option(section.name, section.gid))], session.sectionGid || '');
    }

    const options = pickerOptionsCache.get(session.projectGid)?.value;
    // Occurrence d'une série liée sans tâche propre (taskGid null) : rien à y appliquer.
    const noTask = session.linked?.taskGid === null;
    for (const name of ['assignee', 'estimate', 'priority']) row(name).hidden = !show || !options || noTask;
    if (!options) return;
    const { fields, fieldsTouched, linked } = session;
    // Nouvel événement : la personne connectée par défaut.
    if (!linked && !fieldsTouched.has('assignee')) fields.assignee = options.me.gid;
    const keep = () => (linked ? [new Option('Inchangé', KEEP)] : []);
    const shown = (field) => (fieldsTouched.has(field) ? fields[field] || '' : linked ? KEEP : fields[field] || '');
    const members = options.members.some((member) => member.gid === options.me.gid) ? options.members : [options.me, ...options.members];
    fillSelect(row('assignee').querySelector('select'),
      [...keep(), new Option('Aucun responsable', ''), ...members.map((member) => new Option(memberLabel(member), member.gid))], shown('assignee'));
    fillSelect(row('priority').querySelector('select'),
      [...keep(), new Option('Aucune', ''), ...options.priorityOptions.map((option) => new Option(option.name, option.gid))], shown('priority'));
    const estimate = row('estimate').querySelector('input');
    estimate.placeholder = linked ? 'Inchangée' : '';
    showEstimate();
  }

  // Durée non choisie : celle du rendez-vous lue dans l'éditeur (affichage
  // seulement : sans choix, le moteur prend la durée de l'événement).
  function showEstimate() {
    const input = session?.picker?.querySelector('#aga-asana-estimate');
    if (!input || input.closest('[hidden]')) return;
    const { fields, fieldsTouched, linked } = session;
    const hours = fieldsTouched.has('estimate') ? fields.estimate : linked ? null : readEventHours(session.root);
    const value = typeof hours === 'number' ? String(hours) : '';
    if (input.value !== value && (!fieldsTouched.has('estimate') || document.activeElement !== input)) input.value = value;
  }

  // Heure « 10:30 », « 10 h 30 », « 10 h », « 3pm ».
  const TIME = String.raw`(\d{1,2})(?:\s?(?::|h)\s?(\d{2})?)?\s?([ap]\.?m\.?)?`;
  function parseTime(hours, minutes, suffix) {
    const h = Number(hours);
    const s = suffix?.[0].toLowerCase() || null;
    if (h > 23) return null;
    return { minutes: (s ? h % 12 + (s === 'p' ? 12 : 0) : h) * 60 + Number(minutes || 0), suffix: s, hours: h };
  }

  // Durée en heures (2 décimales) du rendez-vous affiché : champs « Heure de
  // début / de fin », sinon une plage « 10:00 – 11:30 » du texte. null si rien.
  function readEventHours(root) {
    if (!root) return null;
    const read = (selector) => {
      const element = root.querySelector(selector);
      return element ? (element.value || element.textContent || '').trim() : '';
    };
    const start = read(S.startTimeInput);
    const end = read(S.endTimeInput);
    let match = start && end ? `${start} – ${end}`.match(new RegExp(`^${TIME} – ${TIME}$`, 'i')) : null;
    if (!match) {
      // Page complète sans champs d'heure : rien (le texte de toute la page n'est pas lu).
      if (root === document) return null;
      // Une plage sans « : », « h » ni am/pm (« 14 – 15 octobre ») n'est pas une heure.
      const text = root.textContent.replace(/\s+/g, ' ');
      match = [...text.matchAll(new RegExp(`${TIME} ?[–-] ?${TIME}`, 'gi'))].find((candidate) => /[:h]|[ap]\.?m/i.test(candidate[0]));
    }
    if (!match) return null;
    const from = parseTime(match[1], match[2], match[3]);
    const to = parseTime(match[4], match[5], match[6]);
    if (!from || !to) return null;
    // « 10 – 11am » : le début prend le suffixe de la fin (« 11 – 1pm » : 11 h).
    let startMinutes = from.minutes;
    if (!from.suffix && to.suffix) {
      startMinutes = (from.hours % 12 + (to.suffix === 'p' ? 12 : 0)) * 60 + Number(match[2] || 0);
      if (startMinutes > to.minutes) startMinutes -= 12 * 60;
    }
    let minutes = to.minutes - startMinutes;
    if (minutes <= 0) minutes += 24 * 60;
    return Math.round(minutes / 60 * 100) / 100;
  }

  // Valeurs à envoyer : seulement les champs changés ; pour une nouvelle tâche,
  // le responsable affiché (la personne connectée par défaut) — jamais pour un
  // événement dont la liaison n'est pas encore connue.
  function taskFieldsPayload(current) {
    const payload = {};
    const { fields, fieldsTouched } = current;
    const isNew = !current.linked && (!current.eventRef || current.linkChecked);
    if (fieldsTouched.has('assignee') || (isNew && fields.assignee !== undefined)) payload.assigneeGid = fields.assignee ?? null;
    if (fieldsTouched.has('estimate')) payload.estimateHours = fields.estimate ?? null;
    if (fieldsTouched.has('priority')) payload.priorityOptionGid = fields.priority ?? null;
    return payload;
  }

  // --- Tâche liée : nom, lien, « Marquer terminée » ------------------------

  function asanaLink(url, text) {
    const link = control('a', null, { href: url, target: '_blank', rel: 'noopener noreferrer', textContent: text });
    return link;
  }

  function isAsanaUrl(url) {
    return typeof url === 'string' && url.startsWith('https://app.asana.com/');
  }

  function renderLinkedRow() {
    const row = session?.picker?.querySelector('.aga-asana-linked-row');
    if (!row) return;
    const linked = session.linked;
    row.hidden = !linked?.taskGid;
    if (row.hidden) return;
    const label = control('span', null, { className: 'aga-asana-linked-label', textContent: 'Tâche liée :' });
    const name = isAsanaUrl(linked.taskUrl) ? asanaLink(linked.taskUrl, linked.taskName || 'Ouvrir dans Asana')
      : control('span', null, { textContent: linked.taskName || '' });
    const status = control('span', null, { className: 'aga-asana-linked-status' });
    status.setAttribute('role', 'status');
    const items = [label, name];
    if (linked.completed) {
      status.textContent = 'Terminée';
    } else if (session.kind === 'details') {
      const button = control('button', null, { type: 'button', className: 'aga-asana-complete', textContent: 'Marquer terminée' });
      button.addEventListener('click', () => completeTask(button, status));
      items.push(button);
    }
    row.replaceChildren(...items, status);
  }

  function completeTask(button, status) {
    const current = session;
    button.disabled = true;
    status.textContent = '';
    send('completeLinkedTask', { eventRef: current.eventRef }).then(() => {
      if (current.linked) current.linked.completed = true;
      button.remove();
      status.textContent = 'Terminée';
    }, (error) => {
      button.disabled = false;
      status.textContent = `Échec : ${error.message}`;
    });
  }

  // --- Message après « Enregistrer » ----------------------------------------

  // Jetons envoyés par cette page → { linked (tâche déjà liée), projectGid }.
  const sentTokens = new Map();

  // R2 : 5 derniers projets enregistrés avec succès (chrome.storage.local, relus
  // à chaque ouverture d'éditeur : un autre onglet a pu les changer).
  const RECENT_KEY = 'recentProjectGids';
  let recentProjectGids = [];

  function loadRecentProjects() {
    chrome.storage.local.get(RECENT_KEY).then((data) => {
      recentProjectGids = Array.isArray(data[RECENT_KEY]) ? data[RECENT_KEY] : [];
      if (session?.picker && session.projectsState) fillPicker(session.picker.querySelector('#aga-asana-project'), session.projectsState);
    }).catch(() => {});
  }

  function rememberProject(projectGid) {
    if (!projectGid) return;
    chrome.storage.local.get(RECENT_KEY).then((data) => {
      const gids = Array.isArray(data[RECENT_KEY]) ? data[RECENT_KEY] : [];
      recentProjectGids = [projectGid, ...gids.filter((gid) => gid !== projectGid)].slice(0, 5);
      return chrome.storage.local.set({ [RECENT_KEY]: recentProjectGids });
    }).catch(() => {});
  }
  const TOAST_MS = 6000;
  let toast = null;
  let toastTimer = null;

  function showToast(text, url) {
    if (!toast?.isConnected) {
      toast = control('div', null, { className: 'aga-asana-toast' });
      toast.setAttribute('role', 'status');
      toast.hidden = true;
      document.body.append(toast);
    }
    toast.replaceChildren(control('span', null, { textContent: text }), ...(isAsanaUrl(url) ? [asanaLink(url, 'Ouvrir dans Asana')] : []));
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; toast.replaceChildren(); }, TOAST_MS);
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== 'calendarSaveResult' || !sentTokens.has(message.token)) return;
    const { linked: wasLinked, projectGid, onFailure } = sentTokens.get(message.token);
    sentTokens.delete(message.token);
    if (message.ok) rememberProject(projectGid);
    if (message.ok) showToast(`${wasLinked ? 'Tâche mise à jour' : 'Tâche créée'} : ${message.taskName || ''}`, message.taskUrl);
    else {
      onFailure?.();
      showToast(`Échec : ${message.error || 'erreur inconnue.'}`);
    }
  });

  // onFailure : appelé si l'envoi échoue ou si le service worker renvoie un échec.
  function sendSave(payload, onFailure) {
    sentTokens.set(payload.token, { linked: payload.linked, projectGid: payload.projectGid, onFailure });
    return send('calendarEventSaved', payload).catch((error) => {
      sentTokens.delete(payload.token);
      onFailure?.();
      showToast(`Échec : ${error.message}`);
      reportError(`Envoi à Asana impossible : ${error.message}`);
      throw error;
    });
  }

  // Liste des projets gardée pour la durée de la page : affichée tout de suite
  // à chaque ouverture, relue en arrière-plan au-delà d'une minute.
  const PROJECTS_CACHE_MS = 60 * 1000;
  let projectsCache = null;

  async function loadProjects() {
    const current = session;
    // Projet ou agenda tout juste créé : listes relues, puis la liste se remplit de nouveau.
    send('refreshLists').then((refreshed) => {
      if (!refreshed) return;
      projectsCache = null;
      if (session === current) loadProjects();
    }).catch(() => {});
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
    if (session === current && current.picker) fillPicker(current.picker.querySelector('#aga-asana-project'), current.projectsState);
  }

  // touched : choix fait par la personne, jamais remplacé par la présélection.
  function onProjectChange(value) {
    if (!session) return;
    const before = session.projectGid;
    Object.assign(session, { projectGid: value || null, touched: true });
    // Autre projet : la section et la tâche parente choisies n'en font plus partie.
    if (session.projectGid !== before) Object.assign(session, { sectionGid: null, parentGid: null });
    if (session.projectGid) {
      prepareSave(session);
      loadParentTasks(session.projectGid);
      loadPickerOptions(session.projectGid);
    }
    renderParentRow();
    renderFields();
    if (session.kind === 'details') applyDetailsChoice();
  }

  // Fenêtre de détail : le choix est envoyé aussitôt. « Aucun », ou le projet
  // actuel sans autre changement : rien n'est envoyé (une tâche liée n'est
  // jamais déliée).
  async function applyDetailsChoice() {
    const current = session;
    if (!current.projectGid) return;
    // « Sous-tâche » sans parente : rien n'est envoyé (une sous-tâche liée n'est pas détachée).
    if (current.asSubtask && !current.parentGid) return showToast('Choisissez une tâche parente.');
    // Nouvelle tâche : le responsable par défaut (la personne connectée) d'abord.
    if (!current.linked) await loadPickerOptions(current.projectGid);
    // Vérifié après l'attente : un choix fait pendant le chargement a pu partir avec un envoi précédent.
    if (session !== current || (current.linked && keepsLinkedTarget(current) && !current.fieldsTouched.size)) return;
    if (!current.linked) renderFields();
    const target = {
      projectGid: current.projectGid,
      sectionGid: current.sectionGid || null,
      parentGid: current.parentGid || null,
    };
    const payload = {
      token: crypto.randomUUID(),
      ...target,
      ...taskFieldsPayload(current),
      eventRef: current.eventRef,
      savedAt: Date.now(),
      linked: Boolean(current.linked),
      // Événement déjà enregistré : lu tout de suite, sans attendre Google.
      alreadySaved: true,
    };
    // Posé avant l'envoi (un choix suivant est comparé à celui-ci : pas de double
    // envoi), rétabli en cas d'échec du dernier envoi.
    const before = { linked: current.linked, fieldsTouched: new Set(current.fieldsTouched) };
    current.linked = { ...current.linked, ...target, projectName: null, parentName: null };
    current.fieldsTouched.clear();
    current.lastToken = payload.token;
    sendSave(payload, () => {
      if (current.lastToken === payload.token) Object.assign(current, before);
    }).then(() => {
      if (session !== current) return;
      const select = current.picker?.querySelector('#aga-asana-project');
      if (select) select.title = 'Envoyé : la tâche est créée ou déplacée dans quelques secondes.';
    }, () => {});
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
    if (session !== current) return;
    current.linkChecked = true;
    // Lié (même sans projet connu) : jamais traité comme un nouvel événement.
    if (!link?.linked) return;
    current.linked = {
      projectGid: link.projectGid,
      sectionGid: link.sectionGid || null,
      projectName: link.projectName || null,
      parentGid: link.parentGid || null,
      parentName: link.parentName || null,
      taskGid: link.taskGid || null,
      taskName: link.taskName || null,
      taskUrl: link.taskUrl || null,
      completed: link.completed === true,
    };
    if (!current.touched && link.projectGid) {
      Object.assign(current, { projectGid: link.projectGid, sectionGid: current.linked.sectionGid, parentGid: current.linked.parentGid, asSubtask: Boolean(current.linked.parentGid) });
    }
    if (current.projectGid) {
      prepareSave(current);
      loadParentTasks(current.projectGid);
      loadPickerOptions(current.projectGid);
    }
    if (current.picker) fillPicker(current.picker.querySelector('#aga-asana-project'), current.projectsState);
  }

  // À la première interaction avec la liste des projets (ou au projet présélectionné), le service worker note l'état
  // actuel (événements existants, ou date de modification de l'événement
  // ouvert) pour reconnaître ensuite l'enregistrement, même très rapide.
  // « Aucun » : rien à préparer. Fenêtre de détail : événement déjà enregistré.
  function prepareSave(current) {
    if (current.token || current.kind === 'details') return;
    current.token = crypto.randomUUID();
    send('prepareCalendarSave', { token: current.token, eventRef: current.eventRef }).catch((error) =>
      reportError(`Préparation de la tâche Asana impossible : ${error.message}`));
  }

  // --- Enregistrement ------------------------------------------------------

  // Même projet que la tâche liée, avec la même section ou le projet seul.
  function keepsLinkedTarget({ projectGid, sectionGid, parentGid, linked }) {
    if ((parentGid || null) !== (linked.parentGid || null)) return false;
    return projectGid === linked.projectGid && (!sectionGid || sectionGid === linked.sectionGid);
  }

  function onSave() {
    // Sans projet (« Aucun ») : rien n'est envoyé, une tâche liée n'est jamais déliée.
    if (!session?.projectGid || !session.picker?.isConnected) return;
    // Revérifié ici : l'onglet (Événement, Tâche…) peut avoir changé à l'instant.
    if (session.kind === 'details' || !isEventTypeSelected(session)) return;
    if (session.asSubtask && !session.parentGid) return showToast('Choisissez une tâche parente : aucune tâche créée.');
    // Tâche liée laissée dans son projet et sa section, sans autre changement : rien à envoyer.
    if (session.linked && keepsLinkedTarget(session) && !session.fieldsTouched.size) return;
    // Un même clic peut arriver deux fois (clic + Entrée) : on filtre.
    if (session.lastSentAt && Date.now() - session.lastSentAt < 2000) return;
    session.lastSentAt = Date.now();
    // Événement existant (eventRef) : le service worker lie la tâche ou la déplace.
    sendSave({
      token: session.token,
      projectGid: session.projectGid,
      sectionGid: session.sectionGid || null,
      parentGid: session.parentGid || null,
      ...taskFieldsPayload(session),
      eventRef: session.eventRef,
      savedAt: Date.now(),
      // Tâche déjà liée : le service worker la déplace sans attendre Google.
      linked: Boolean(session.linked),
    }).catch(() => {});
  }

  document.addEventListener('click', (event) => {
    try {
      if (!session?.projectGid || !extensionAlive()) return;
      const button = event.target.closest?.(S.clickable);
      if (!button || !session.root.contains(button)) return;
      if (isSaveButton(button)) onSave();
      else if (session.kind === 'dialog' && [button.textContent.trim(), button.getAttribute('aria-label')].some((text) => S.moreOptionsTexts.includes(text))) {
        session.toMoreOptions = true;
      }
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
    // Seul un choix fait par la personne, puis « Autres options », est reporté
    // (jamais la présélection d'un événement lié, ni une fenêtre fermée ou
    // enregistrée : un nouvel événement n'a jamais de projet présélectionné).
    if (session?.projectGid && session.touched && session.toMoreOptions) {
      const { projectGid, sectionGid, parentGid, asSubtask, token, fields, fieldsTouched } = session;
      lastClosedSelection = { projectGid, sectionGid, parentGid, asSubtask, token, fields, fieldsTouched, at: Date.now() };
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
      // « Créer comme : Sous-tâche » (la liste « Sous-tâche de » est alors affichée).
      asSubtask: false,
      token: null,
      projectsState: null,
      // Tâche liée à l'événement ouvert : { projectGid, sectionGid, projectName }.
      linked: null,
      // getEventLink a répondu (événement existant) : liaison connue.
      linkChecked: false,
      touched: false,
      // Responsable (assignee), durée (estimate), priorité (priority) ; seuls
      // les champs de fieldsTouched sont envoyés (sauf responsable d'une nouvelle tâche).
      fields: {},
      fieldsTouched: new Set(),
      toMoreOptions: false,
    };
    const carried = lastClosedSelection;
    lastClosedSelection = null;
    if (editor.kind === 'page' && !editor.eventRef && carried && Date.now() - carried.at < CARRY_OVER_MS) {
      const { projectGid, sectionGid, parentGid, asSubtask, token, fields, fieldsTouched } = carried;
      Object.assign(session, { projectGid, sectionGid, parentGid: parentGid || null, asSubtask, token, fields, fieldsTouched, touched: true });
      loadParentTasks(projectGid);
      loadPickerOptions(projectGid);
    }
    if (session.eventRef) loadEventLink();
    loadRecentProjects();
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
      // Page de modification : hauteur fixe sans défilement, champs côte à côte
      // (sinon le bas du formulaire de Google sort de l'écran).
      session.picker.classList.toggle('aga-asana-compact', editor.kind === 'page');
      point.parent.insertBefore(session.picker, point.before);
      fillPicker(session.picker.querySelector('#aga-asana-project'), session.projectsState);
    }
    session.picker.hidden = !isEventTypeSelected(editor);
    // Heures du rendez-vous modifiées : durée affichée suivie (si non choisie).
    if (!session.picker.hidden) showEstimate();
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
