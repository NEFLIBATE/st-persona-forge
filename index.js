import { chatKey, appliedCardType, mountPlayContext, normalizeCardTypeOverride, playContextPanel } from './play-context.js';
import { mountReferences, normalizeReferences, referencesPanel } from './references.js';
import { WORLD_GROUPS, CHOICE_GROUPS, getChoiceOptions, toggleTrait } from './catalog.js';
import { THEMES, GENDERS, DETAIL_GROUPS, DETAIL_FIELDS, getDetails, DEFAULT_FORM, MAX_DESCRIPTION, uid, normalizePersona, makeTemplate, buildPrompt, toNativeBackup, parseImport, safeFilename, requestGeneration, parseGenerationResult, getGenerationBudget } from './core.js';

const KEY = 'st_persona_forge_v1';
const context = () => globalThis.SillyTavern.getContext();
let root, state, busy = false, imageFile = null, imageURL = '', previousFocus, personaModule;
let saveTimer;
let scrollLocks = null;
let detailUndo = null;
let references, playContext;
let detailOpenBeforeFilter = null;
const choiceLimits = { identity: 36, traits: 36, relation: 36 };
const $ = id => root.querySelector(`#pf-${id}`);
const button = (id, label, cls = '') => `<button type="button" id="pf-${id}" class="pf-button ${cls}">${label}</button>`;
const field = (id, label, placeholder = '', max = 500) => `<label class="pf-field"><span>${label}</span><input id="pf-${id}" maxlength="${max}" placeholder="${placeholder}"></label>`;

function settings() {
    const c = context();
    const defaults = { form: { ...DEFAULT_FORM }, current: { name: '', title: '', description: '' }, drafts: [], lastOutput: '', lastOutputAt: '', lastOutputNote: '' };
    let stored = c.extensionSettings[KEY];
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) stored = defaults;
    stored.form = { ...DEFAULT_FORM, ...stored.form };
    if (!GENDERS.includes(stored.form.gender)) {
        stored.form.genderCustom = typeof stored.form.gender === 'string' ? stored.form.gender : '';
        stored.form.gender = stored.form.genderCustom ? '自定义' : '自由设定';
    }
    stored.form.details = getDetails(stored.form);
    stored.references = normalizeReferences(stored.references);
    stored.cardTypeOverride = normalizeCardTypeOverride(stored.cardTypeOverride);
    stored.current = { ...defaults.current, ...stored.current };
    stored.lastOutput = typeof stored.lastOutput === 'string' ? stored.lastOutput.slice(0, 100000) : '';
    stored.lastOutputAt = typeof stored.lastOutputAt === 'string' ? stored.lastOutputAt : '';
    stored.lastOutputNote = typeof stored.lastOutputNote === 'string' ? stored.lastOutputNote : '';
    stored.drafts = Array.isArray(stored.drafts) ? stored.drafts.slice(0, 50) : [];
    c.extensionSettings[KEY] = stored;
    return stored;
}
function syncGenderField() { $('gender-custom-field').hidden = $('gender').value !== '自定义'; }
function syncThemeField() { $('theme-custom-field').hidden = $('theme').value !== 'custom'; }
function choicePanel(kind) {
    const groups = CHOICE_GROUPS[kind];
    const labels = { identity: '浏览职业', traits: '浏览性格关键词', relation: '浏览关系范例' };
    return `<details class="pf-choice-panel" id="pf-${kind}-picker"><summary>${labels[kind]} <small>${kind === 'traits' ? '可多选' : ''}</small></summary><div class="pf-grid">
      <label class="pf-field"><span>搜索选项</span><input id="pf-${kind}-search" type="search" maxlength="100" placeholder="搜索名称或分类"></label>
      <label class="pf-field"><span>筛选分类</span><select id="pf-${kind}-category" aria-label="${kind}选项分类">${kind === 'identity' ? '<option value="recommended">当前题材推荐</option>' : ''}<option value="all">全部分类</option>${groups.map(group => `<option value="${group.id}">${group.label}</option>`).join('')}</select></label>
      </div>
      <div class="pf-choice-list" id="pf-${kind}-options" role="group" aria-label="${kind}候选选项"></div><p class="pf-muted" id="pf-${kind}-results" role="status" aria-live="polite"></p>${button(kind + '-more', '显示更多', 'pf-small')}
    </details>`;
}
function syncChoiceSelection(kind) {
    const selected = kind === 'traits' ? new Set($('traits').value.split(/[、，,；;\n]+/).map(value => value.trim())) : new Set([$(kind).value.trim()]);
    for (const item of $(kind + '-options').querySelectorAll('button')) item.setAttribute('aria-pressed', String(selected.has(item.dataset.value)));
}
function renderChoices(kind) {
    const options = getChoiceOptions(kind, {theme: state.form.theme, category: $(kind + '-category').value, query: $(kind + '-search').value});
    const list = $(kind + '-options'); list.replaceChildren();
    for (const option of options.slice(0, choiceLimits[kind])) {
        const item = document.createElement('button'); item.type = 'button'; item.className = 'pf-choice'; item.dataset.value = option.value;
        item.textContent = option.value; item.title = option.group; item.disabled = busy;
        item.addEventListener('click', () => guard(() => {
            if (busy) return;
            const value = kind === 'traits' ? toggleTrait($(kind).value, option.value, $(kind).maxLength) : option.value;
            $(kind).value = value; state.form[kind] = value; syncChoiceSelection(kind); queueSave();
        }));
        list.append(item);
    }
    syncChoiceSelection(kind);
    $(kind + '-results').textContent = options.length ? `显示 ${Math.min(choiceLimits[kind], options.length)}/${options.length} 个选项` : '没有匹配选项，可更换关键词或选择全部分类；也可以直接手写。';
    $(kind + '-more').hidden = options.length <= choiceLimits[kind];
}
function detailPanel() {
    return `<section class="pf-detail-panel" aria-labelledby="pf-detail-heading">
      <div class="pf-grid"><label class="pf-field"><span>搜索细节</span><input id="pf-detail-search" type="search" maxlength="100" placeholder="例如：声音、恐惧、旧友"></label>
      <label class="pf-field"><span>快速定位分组</span><select id="pf-detail-jump"><option value="">选择分组…</option>${DETAIL_GROUPS.map(group => `<option value="${group.id}">${group.label}</option>`).join('')}</select></label></div>
      <div class="pf-detail-tools"><label class="pf-check"><input id="pf-detail-filled" type="checkbox">只看已填写</label>${button('expand-details', '展开全部', 'pf-small')}${button('collapse-details', '收起全部', 'pf-small')}${button('clear-details', '清空细节', 'pf-small')}</div>
      <p class="pf-muted" id="pf-detail-results" role="status" aria-live="polite"></p>
      ${DETAIL_GROUPS.map(group => `<details class="pf-details" id="pf-detail-group-${group.id}"><summary><span>${group.label}</span> <small id="pf-detail-count-${group.id}"></small></summary><div class="pf-grid">${group.fields.map(([key, label, placeholder]) => `<label class="pf-field" id="pf-detail-field-${key}"><span>${label}</span><textarea id="pf-detail-${key}" rows="2" maxlength="1000" placeholder="${placeholder}"></textarea></label>`).join('')}</div></details>`).join('')}</section>`;
}
function filterDetails() {
    const query = $('detail-search').value.trim().toLocaleLowerCase();
    const tokens = query.split(/\s+/).filter(Boolean), filledOnly = $('detail-filled').checked;
    const filtering = tokens.length > 0 || filledOnly;
    if (filtering && !detailOpenBeforeFilter) detailOpenBeforeFilter = new Map(DETAIL_GROUPS.map(group => [group.id, $('detail-group-' + group.id).open]));
    let total = 0;
    for (const group of DETAIL_GROUPS) {
        let visible = 0;
        for (const [key, label, placeholder] of group.fields) {
            const value = state.form.details[key] || '';
            const haystack = `${group.label} ${label} ${placeholder} ${value}`.toLocaleLowerCase();
            const matches = (!filledOnly || value.trim()) && tokens.every(token => haystack.includes(token));
            $('detail-field-' + key).hidden = !matches;
            if (matches) visible++;
        }
        const element = $('detail-group-' + group.id);
        element.hidden = visible === 0;
        if (filtering && visible) element.open = true;
        else if (!filtering && detailOpenBeforeFilter) element.open = detailOpenBeforeFilter.get(group.id);
        total += visible;
    }
    if (!filtering) detailOpenBeforeFilter = null;
    $('detail-results').textContent = filtering ? (total ? `显示 ${total}/${DETAIL_FIELDS.length} 项，筛选不会删除或排除生成时使用的内容。` : '没有匹配项。可更换关键词或取消“只看已填写”。') : '按需展开分组；每项最多1000字符，所有已填细节都会用于生成。';
}
function syncDetailCounter() {
    const values = getDetails(state.form);
    $('detail-count').textContent = `${Object.keys(values).length}/${DETAIL_FIELDS.length} 已填写`;
    for (const group of DETAIL_GROUPS) $('detail-count-' + group.id).textContent = `${group.fields.filter(([key]) => values[key]).length}/${group.fields.length}`;
    $('clear-details').textContent = detailUndo ? '撤销清空' : '清空细节';
    filterDetails();
}
function restoreDetailInputs() {
    for (const [key] of DETAIL_FIELDS) $('detail-' + key).value = state.form.details[key] || '';
    syncDetailCounter();
}
function persist() { context().saveSettingsDebounced(); }
function renderModelOutput() {
    $('raw-output').value = state.lastOutput;
    $('raw-info').textContent = state.lastOutputAt ? `保存于 ${new Date(state.lastOutputAt).toLocaleString()}${state.lastOutputNote ? ' · ' + state.lastOutputNote : ''}` : '尚无模型输出。';
}
function rememberModelOutput(result) {
    let raw;
    try { raw = typeof result === 'string' ? result : result == null ? '' : JSON.stringify(result, null, 2); }
    catch { raw = String(result); }
    state.lastOutput = String(raw ?? '').slice(0, 100000);
    state.lastOutputAt = new Date().toISOString();
    state.lastOutputNote = raw?.length > 100000 ? '原始输出过长，仅保留前100000字符。' : '';
    renderModelOutput(); persist();
}
function noteModelOutput(message) {
    state.lastOutputNote = [state.lastOutputNote, message].filter(Boolean).join(' ');
    renderModelOutput(); persist();
}
function queueSave() { clearTimeout(saveTimer); saveTimer = setTimeout(persist, 400); }
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('pf-error', error); }
function report(error) { console.error('[Persona Forge]', error); status(error.message || String(error), true); }
function readEditor() {
    return { name: $('out-name').value.trim(), title: $('out-title').value.trim(), description: $('description').value.trim() };
}
function syncEditor() {
    state.current = readEditor();
    $('count').textContent = `${state.current.description.length.toLocaleString()} 字符`;
    queueSave();
}
function setEditorView(preview) {
    const { name, title, description } = readEditor();
    if (preview) {
        $('preview-name').textContent = name || '未命名设定';
        $('preview-title').textContent = title;
        $('preview-title').hidden = !title;
        $('preview-description').textContent = description || '填写设定描述后，即可在这里阅读。';
    }
    $('editor-form').hidden = preview;
    $('editor-preview').hidden = !preview;
    $('show-preview').setAttribute('aria-pressed', String(preview));
    $('show-editor').setAttribute('aria-pressed', String(!preview));
}
function setEditor(persona) {
    $('out-name').value = persona.name || '';
    $('out-title').value = persona.title || '';
    $('description').value = persona.description || '';
    syncEditor();
    setEditorView(!$('editor-preview').hidden);
}
function snapshot(persona = state.current) {
    if (!persona?.name?.trim() || !persona?.description?.trim()) return;
    const p = normalizePersona(persona);
    const first = state.drafts[0];
    if (first && JSON.stringify(first.persona) === JSON.stringify(p)) return;
    state.drafts.unshift({ id: uid(), date: new Date().toISOString(), persona: p });
    state.drafts = state.drafts.slice(0, 50);
    persist(); renderDrafts();
}
function replaceEditor(persona) { snapshot(readEditor()); setEditor(persona); }
function setBusy(value) {
    busy = value;
    root.querySelectorAll('input,select,textarea,button').forEach(el => {
        if (!el.matches('.pf-nav button, #pf-close, #pf-show-editor, #pf-show-preview')) el.disabled = value;
    });
}
async function guard(action) { try { await action(); } catch (e) { report(e); } }
function download(data, name, type) {
    const url = URL.createObjectURL(new Blob([data], { type }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = name;
    document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
}
async function loadPersonaModule() {
    if (!personaModule) personaModule = await import(new URL('../../../personas.js', import.meta.url).href);
    return personaModule;
}
async function powerSettings() { return context().powerUserSettings || (await import(new URL('../../../power-user.js', import.meta.url).href)).power_user; }
async function refreshPersonas() {
    try {
        const power = await powerSettings();
        const select = $('existing'); const previous = select.value;
        select.replaceChildren(new Option('选择已有用户设定…', ''));
        for (const [key, name] of Object.entries(power.personas || {})) select.add(new Option(String(name), key));
        if ([...select.options].some(x => x.value === previous)) select.value = previous;
    } catch { status('当前版本无法读取设定列表，仍可生成及导出 JSON。'); }
}
function renderDrafts() {
    const list = $('drafts'); list.replaceChildren();
    const drafts = state.drafts.filter(item => item?.persona);
    const query = $('draft-search').value.trim().toLocaleLowerCase();
    const matches = drafts.filter(({ persona }) => [persona.name, persona.title, persona.description]
        .some(value => String(value || '').toLocaleLowerCase().includes(query)));
    $('draft-count').textContent = query ? `${matches.length}/${drafts.length} 条匹配` : `${drafts.length}/50 份`;
    if (!matches.length) {
        const empty = document.createElement('p'); empty.className = 'pf-empty';
        empty.textContent = drafts.length ? '没有匹配的草稿。' : '暂无草稿。在编辑区点击「保存草稿」可留存当前版本。';
        list.append(empty);
    }
    for (const item of matches) {
        const row = document.createElement('div'); row.className = 'pf-draft';
        const load = document.createElement('button'); load.type = 'button'; load.className = 'pf-draft-load';
        const name = document.createElement('strong'); name.textContent = item.persona.name || '未命名设定';
        const metadata = document.createElement('small');
        const date = new Date(item.date);
        metadata.textContent = [item.persona.title, Number.isFinite(date.getTime()) ? date.toLocaleString() : ''].filter(Boolean).join(' · ');
        const excerpt = document.createElement('span'); excerpt.textContent = String(item.persona.description || '').slice(0, 160);
        load.append(name, metadata, excerpt);
        load.addEventListener('click', () => {
            if (busy) return;
            guard(() => { replaceEditor(normalizePersona(item.persona)); setEditorView(false); goToPart('editor', true); status('已载入草稿。'); });
        });
        const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'pf-button pf-small'; remove.textContent = '删除';
        remove.setAttribute('aria-label', `删除草稿：${name.textContent}`);
        remove.addEventListener('click', () => {
            if (busy) return;
            state.drafts = state.drafts.filter(x => x?.id !== item.id); persist(); renderDrafts();
            $('draft-search').focus({ preventScroll: true });
        });
        row.append(load, remove); list.append(row);
    }
}
async function generate() {
    if (busy) return;
    const c = context();
    const fn = state.form.mode === 'chat' ? c.generateQuietPrompt : c.generateRaw;
    if (typeof fn !== 'function') throw new Error('当前酒馆版本缺少生成接口，请升级或使用本地模板。');
    if (c.onlineStatus === 'no_connection') throw new Error('请先在酒馆连接可用的模型 API，或使用免 API 模板。');
    const form = { ...state.form }, current = readEditor();
    const length = getGenerationBudget(form.length);
    const sourceChat = chatKey(c);
    const chat = playContext.messagesForGeneration();
    setBusy(true); status('正在读取已选创作参考…');
    let received = false;
    try {
        const refs = await references.collect();
        if ((form.mode === 'chat' || chat.length) && chatKey(context()) !== sourceChat) {
            throw new Error('生成前切换了聊天，请确认当前聊天后再生成。');
        }
        refs.cardType = appliedCardType(refs.profile, state.cardTypeOverride);
        refs.chat = chat;
        const prompt = buildPrompt(form, current.name && current.description ? current : null, refs.character, refs);
        status('正在使用酒馆当前连接生成，请稍候。可关闭窗口，结果会保留。');
        const result = await requestGeneration(c, form.mode, prompt, length);
        rememberModelOutput(result); received = true;
        const parsed = parseGenerationResult(result, form.name || current.name);
        if (parsed.warning) noteModelOutput(parsed.warning);
        replaceEditor(parsed.persona); snapshot(parsed.persona); revealEditor();
        status(parsed.warning || '生成完成。可以继续修改，再新增到酒馆或导出。', parsed.partial);
    } catch (error) {
        if (received) noteModelOutput(error.message || String(error));
        throw error;
    } finally { setBusy(false); }
}
async function placeholderAvatar(name) {
    const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 600;
    const ctx = canvas.getContext('2d');
    const gradient = ctx.createLinearGradient(0, 0, 400, 600); gradient.addColorStop(0, '#e2edce'); gradient.addColorStop(1, '#a9cfb8');
    ctx.fillStyle = gradient; ctx.fillRect(0, 0, 400, 600);
    ctx.fillStyle = '#254c3a'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = '140px sans-serif';
    ctx.fillText(Array.from(name)[0] || 'P', 200, 275);
    ctx.font = '20px sans-serif'; ctx.fillText('PERSONA FORGE', 200, 480);
    return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('无法创建头像，请选择本地图片。')), 'image/png'));
}
async function installPersona() {
    if (busy) return;
    const p = normalizePersona(readEditor());
    const c = context(), mod = await loadPersonaModule();
    if (typeof mod.initPersona !== 'function' || typeof mod.getUserAvatars !== 'function') throw new Error('此版本不支持一键新增，请导出酒馆 JSON 后在用户设定管理中恢复。');
    const activate = $('activate').checked;
    if (activate && typeof mod.setUserAvatar !== 'function') throw new Error('此版本无法自动切换，请取消勾选“新增后切换”。');
    const id = `persona-forge-${uid()}.png`;
    const power = await powerSettings();
    if (Object.hasOwn(power.personas || {}, id)) throw new Error('标识冲突，请重试。');
    const image = imageFile || await placeholderAvatar(p.name);
    const form = new FormData(); form.append('avatar', image, id); form.append('overwrite_name', id);
    setBusy(true); status('正在新增用户设定…');
    let created = false;
    try {
        const headers = { ...c.getRequestHeaders() };
        for (const key of Object.keys(headers)) if (key.toLowerCase() === 'content-type') delete headers[key];
        const response = await fetch('/api/avatars/upload', { method: 'POST', headers, body: form });
        if (!response.ok) throw new Error(`头像上传失败（HTTP ${response.status}），设定尚未新增。`);
        const result = await response.json();
        if (result.path !== id) throw new Error('酒馆返回的头像标识与请求不符，请改用 JSON 导入。');
        // Upload succeeded first: a failed upload can never leave a phantom persona.
        await mod.initPersona(id, p.name, p.description, p.title);
        created = true;
        // Older versions ignore the fourth argument. Preserve the optional title there too.
        if (power.persona_descriptions?.[id]) power.persona_descriptions[id].title = p.title;
        persist(); snapshot(p);
        await mod.getUserAvatars(true, id);
        if (activate) await mod.setUserAvatar(id);
        await refreshPersonas();
        status(`已新增“${p.name}”${activate ? '并切换为当前用户设定' : '，可在酒馆用户设定管理中选择'}。`);
    } catch (error) {
        if (created) throw new Error(`“${p.name}”已新增，但界面刷新或切换失败。请刷新酒馆后查看，避免重复新增。${error.message}`);
        // initPersona can write data before a lifecycle listener throws.
        if (power.personas?.[id]) { persist(); throw new Error('设定已写入，但酒馆事件处理失败。请刷新后查看，避免重复新增。'); }
        throw error;
    } finally { setBusy(false); }
}
function syncViewport() {
    root.style.setProperty('--pf-viewport-height', `${Math.round(window.visualViewport?.height || window.innerHeight)}px`);
}
function goToPart(part, focus = false) {
    root.dataset.part = part;
    for (const button of root.querySelectorAll('.pf-nav button')) {
        if (button.id === `pf-nav-${part}`) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
    }
    if (focus) {
        $(`${part}-scroll`).scrollTop = 0;
        if (root.open) $(`${part}-heading`).focus({ preventScroll: true });
    }
}
function revealEditor() {
    if (window.matchMedia('(max-width: 900px)').matches) goToPart('editor', true);
}
function open() {
    if (root.open) return;
    previousFocus = document.activeElement;
    syncViewport();
    scrollLocks = [document.documentElement, document.body].map(element => ({ element, value: element.style.getPropertyValue('overflow'), priority: element.style.getPropertyPriority('overflow') }));
    for (const lock of scrollLocks) lock.element.style.setProperty('overflow', 'hidden', 'important');
    root.hidden = false; root.classList.remove('pf-hidden');
    if (typeof root.showModal === 'function') root.showModal();
    else root.setAttribute('open', '');
    playContext.onOpen();
    if (!busy && ($('reference-panel').open || state.references.card || state.form.characterContext)) guard(references.refresh);
    const connected = context().onlineStatus && context().onlineStatus !== 'no_connection';
    $('connection').textContent = connected ? '模型已连接' : '未连接模型 · 可用模板';
    $('connection').classList.toggle('pf-connected', Boolean(connected));
    refreshPersonas(); $('close').focus({ preventScroll: true });
}
function close() {
    playContext.onClose();
    syncEditor(); persist();
    if (typeof root.close === 'function') root.close(); else root.removeAttribute('open');
    root.hidden = true; root.classList.add('pf-hidden');
    for (const lock of scrollLocks || []) {
        if (lock.value) lock.element.style.setProperty('overflow', lock.value, lock.priority);
        else lock.element.style.removeProperty('overflow');
    }
    scrollLocks = null; previousFocus?.focus?.({ preventScroll: true });
}
function initialize() {
    if (document.getElementById('pf-host')) return;
    state = settings();
    const pageHost = document.createElement('div'); pageHost.id = 'pf-host';
    const shadow = pageHost.attachShadow({ mode: 'open' });
    const sheet = document.createElement('link'); sheet.rel = 'stylesheet'; sheet.href = new URL('./style.css?v=1.9.0', import.meta.url).href;
    const critical = document.createElement('style');
    critical.textContent = ':host{all:initial}:where(dialog#pf-overlay){position:fixed;inset:0;margin:0;padding:0;border:0;max-width:none;max-height:none;width:100%;height:100dvh;background:#f0f5ea;color:#213a31}dialog#pf-overlay[hidden]{display:none!important}';
    shadow.append(critical, sheet);
    root = document.createElement('dialog'); root.id = 'pf-overlay'; root.className = 'pf-hidden'; root.hidden = true;
    root.lang = 'zh-Hans';
    root.setAttribute('aria-labelledby', 'pf-heading');
    shadow.append(root); document.body.append(pageHost);
    window.visualViewport?.addEventListener('resize', syncViewport);
    window.addEventListener('resize', syncViewport);
    root.addEventListener('cancel', event => { event.preventDefault(); close(); });
    root.dataset.part = 'create';
    root.innerHTML = `<section class="pf-window">
      <header class="pf-header">
        <div class="pf-brand">
          <span class="pf-brand-mark" aria-hidden="true"><svg viewBox="0 0 36 44" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M18 37V19M18 29C7 30 5 23 5 18c8 0 13 4 13 11ZM18 23c11 0 14-8 13-15-9 0-13 6-13 15Z" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="m18 29-7-6m7 0 8-10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></span>
          <div><h2 id="pf-heading">用户设定工坊</h2><span class="pf-brand-caption">Persona Forge</span></div>
        </div>
        <div class="pf-header-actions"><span id="pf-connection" class="pf-connection"></span>${button('close', '返回酒馆', 'pf-close')}</div>
      </header>
      <div class="pf-workspace">
        <nav class="pf-nav" aria-label="工作区">
          <button type="button" class="pf-button" id="pf-nav-create" aria-controls="pf-create-section" aria-current="page">创作设定</button>
          <button type="button" class="pf-button" id="pf-nav-editor" aria-controls="pf-editor-section">编辑设定</button>
          <button type="button" class="pf-button" id="pf-nav-drafts" aria-controls="pf-draft-section">草稿与读取</button>
        </nav>
        <main class="pf-body" id="pf-page-content">
          <section class="pf-panel pf-controls" id="pf-create-section" aria-labelledby="pf-create-heading">
            <div class="pf-section-heading"><div><h3 id="pf-create-heading" tabindex="-1">创作方向</h3><p>写下想保留的人物设定，空白项可交给 AI。</p></div></div>
            <div class="pf-scroll" id="pf-create-scroll">
              <div class="pf-grid">
                <label class="pf-field"><span>世界题材</span><select id="pf-theme"></select></label>${field('name', '姓名', '留空则自动取名', 120)}
                <label class="pf-field pf-wide" id="pf-theme-custom-field" hidden><span>自定义世界题材</span><input id="pf-themeCustom" maxlength="100" placeholder="例如：海底古城与蒸汽机械共存的世界"></label>
                ${field('age', '年龄', '例如：25', 80)}<label class="pf-field"><span>性别</span><select id="pf-gender"></select></label>
                <label class="pf-field pf-wide" id="pf-gender-custom-field" hidden><span>自定义性别</span><input id="pf-genderCustom" maxlength="100" placeholder="填写性别，或留空由 AI 设定"></label>
              </div>
              <div class="pf-form-block">${field('identity', '身份／职业', '例如：古籍修复师')}${choicePanel('identity')}</div>
              <div class="pf-form-block">${field('traits', '性格关键词', '例如：慢热、嘴硬心软')}${choicePanel('traits')}</div>
              <div class="pf-form-block">${field('relation', '与对方角色的关系', '例如：失联后重逢的旧友')}${choicePanel('relation')}</div>
              <label class="pf-field"><span>背景、能力与其他要求</span><textarea id="pf-keywords" rows="3" maxlength="4000" placeholder="想保留的经历、弱点、目标或世界规则…"></textarea></label>
              <div class="pf-disclosures">
                <details class="pf-disclosure" id="pf-character-details"><summary><span id="pf-detail-heading">超细人物档案</span><small id="pf-detail-count">0/${DETAIL_FIELDS.length}</small></summary>${detailPanel()}</details>
                <details class="pf-disclosure" id="pf-story-references"><summary>剧情参考</summary>${referencesPanel()}${playContextPanel()}</details>
                <details class="pf-disclosure" id="pf-generation-settings"><summary>生成参考与连接</summary>
                  <div class="pf-grid">
                    <label class="pf-field"><span>输出语言</span><select id="pf-language"><option>简体中文</option><option>繁體中文</option><option>English</option></select></label>
                    <label class="pf-field"><span>设定篇幅</span><select id="pf-length"><option value="short">精简</option><option value="standard">标准</option><option value="detailed">详细</option><option value="dossier">完整档案</option><option value="ultra">超细档案 · 2800–4000字</option></select></label>
                    <label class="pf-field pf-wide"><span>生成模式</span><select id="pf-mode"><option value="raw">独立创作</option><option value="chat">沿用聊天与预设</option></select></label>
                  </div>
                  <p class="pf-muted">AI 使用酒馆当前连接。沿用聊天模式会发送当前聊天上下文；独立创作可在「预览当前聊天」中选择加入消息摘录。</p>
                </details>
              </div>
            </div>
            <div class="pf-panel-footer"><div class="pf-actions">${button('generate', 'AI 生成／完善', 'pf-primary')}${button('template', '免 API 中文模板')}</div></div>
          </section>
          <section class="pf-panel pf-editor" id="pf-editor-section" aria-labelledby="pf-editor-heading">
            <div class="pf-section-heading">
              <div><h3 id="pf-editor-heading" tabindex="-1">用户设定</h3><p>检查姓名与描述，完成后新增到酒馆。</p></div>
              ${button('new', '新建设定', 'pf-small')}
            </div>
            <div class="pf-scroll" id="pf-editor-scroll">
              <div class="pf-view-switch" role="group" aria-label="设定视图">
                <button type="button" class="pf-button" id="pf-show-editor" aria-controls="pf-editor-form" aria-pressed="true">编辑</button>
                <button type="button" class="pf-button" id="pf-show-preview" aria-controls="pf-editor-preview" aria-pressed="false">预览</button>
              </div>
              <div id="pf-editor-form">
                <div class="pf-grid">${field('out-name', '设定姓名', '用于酒馆显示', 120)}${field('out-title', '列表标签', '可选，例如：现代 · 旧友', 160)}</div>
                <label class="pf-field pf-description-field"><span>设定描述 <small id="pf-count">0 字符</small></span><textarea id="pf-description" maxlength="${MAX_DESCRIPTION}" placeholder="生成的设定会出现在这里，也可以直接粘贴或手动编写。支持 {{user}} 和 {{char}} 宏。"></textarea></label>
              </div>
              <article id="pf-editor-preview" class="pf-preview" aria-label="设定预览" hidden><header><h4 id="pf-preview-name"></h4><p id="pf-preview-title" hidden></p></header><p id="pf-preview-description"></p></article>
              <div class="pf-disclosures">
                <details class="pf-disclosure" id="pf-avatar-settings"><summary>头像与启用</summary>
                  <div class="pf-avatar-row"><img id="pf-avatar-preview" alt="待新增的用户头像" hidden><label class="pf-field"><span>头像（可选，本地图片）</span><input id="pf-avatar" type="file" accept="image/png,image/jpeg,image/webp"></label>${button('clear-avatar', '移除', 'pf-small')}</div>
                  <label class="pf-check"><input id="pf-activate" type="checkbox">新增后切换为当前用户设定</label>
                </details>
                <details class="pf-disclosure" id="pf-file-tools"><summary>复制、导入与导出</summary>
                  <div class="pf-actions">${button('copy', '复制描述')}${button('export', '导出酒馆 JSON')}${button('txt', '导出 TXT')}${button('import', '导入 JSON')}<input id="pf-file" type="file" accept=".json,application/json" hidden></div>
                </details>
                <details class="pf-disclosure" id="pf-model-output"><summary>上次模型原始输出</summary><p class="pf-muted">格式异常时，可查看或下载模型已经生成的内容。最多保留 100000 字符。</p><p class="pf-muted" id="pf-raw-info"></p><textarea id="pf-raw-output" rows="5" readonly aria-label="上次模型原始输出"></textarea><div class="pf-actions">${button('download-output', '下载原始输出')}</div></details>
                <details class="pf-disclosure"><summary id="pf-open-help">使用说明</summary><p class="pf-muted">无头像时会以姓名首字作为头像。JSON 可在酒馆「用户设定管理 → 恢复」中导入，文件内不含头像。草稿随酒馆设定保存，临时头像需在刷新页面后重新选择。</p></details>
              </div>
            </div>
            <div class="pf-panel-footer"><div class="pf-actions">${button('install', '新增到酒馆', 'pf-primary')}${button('save', '保存草稿')}</div></div>
          </section>
          <section class="pf-panel pf-drafts" id="pf-draft-section" aria-labelledby="pf-drafts-heading">
            <div class="pf-section-heading"><div><h3 id="pf-drafts-heading" tabindex="-1">草稿与读取</h3><p>管理保存的版本，或读取已有的酒馆设定。</p></div><small id="pf-draft-count">0/50</small></div>
            <div class="pf-scroll" id="pf-drafts-scroll">
              <label class="pf-field"><span>搜索草稿</span><input type="search" id="pf-draft-search" maxlength="120" placeholder="搜索姓名、标签或描述"></label>
              <div id="pf-drafts"></div>
              <details class="pf-disclosure" id="pf-existing-tools"><summary>从酒馆读取已有用户设定</summary><select id="pf-existing" aria-label="已有用户设定"></select><div class="pf-actions">${button('load-existing', '读取到编辑器')}${button('refresh', '刷新列表')}</div><p class="pf-muted">读取后可编辑。点击「新增到酒馆」会创建独立设定。</p></details>
            </div>
          </section>
        </main>
      </div>
      <footer class="pf-footer"><span class="pf-status" id="pf-status" role="status" aria-live="polite">表单和编辑内容会自动保存。</span><span class="pf-version">v1.9.0</span></footer>
    </section>`;
    for (const group of WORLD_GROUPS) {
        const element = document.createElement('optgroup'); element.label = group.label;
        for (const key of group.themes) element.append(new Option(THEMES[key][0], key));
        $('theme').append(element);
    }
    $('theme').add(new Option('自定义世界…', 'custom'));
    for (const gender of GENDERS) $('gender').add(new Option(gender === '自由设定' ? '不指定' : gender, gender));
    for (const key of Object.keys(DEFAULT_FORM)) {
        const el = $(key); if (!el) continue;
        if (el.type === 'checkbox') el.checked = Boolean(state.form[key]); else el.value = state.form[key];
        el.addEventListener('input', () => { state.form[key] = el.type === 'checkbox' ? el.checked : el.value; if (key === 'gender') syncGenderField(); if (key === 'theme') { syncThemeField(); choiceLimits.identity = 36; renderChoices('identity'); } if (CHOICE_GROUPS[key]) syncChoiceSelection(key); queueSave(); });
    }
    references = mountReferences({
        get: $, context, state, save: queueSave, guard, isBusy: () => busy,
        onTypeChange: () => playContext?.refreshType(),
    });
    playContext = mountPlayContext({
        get: $, context, state, save: queueSave, isOpen: () => root.open,
        readType: references.currentProfile,
    });
    syncGenderField(); syncThemeField();
    for (const kind of Object.keys(CHOICE_GROUPS)) renderChoices(kind);
    for (const [key] of DETAIL_FIELDS) {
        const el = $('detail-' + key);
        el.addEventListener('input', () => { state.form.details[key] = el.value; detailUndo = null; syncDetailCounter(); queueSave(); });
    }
    restoreDetailInputs();
    for (const id of ['out-name', 'out-title', 'description']) $(id).addEventListener('input', syncEditor);
    setEditor(state.current); renderDrafts(); renderModelOutput();
    const on = (id, action) => $(id).addEventListener('click', () => guard(action));
    on('close', close);
    for (const kind of Object.keys(CHOICE_GROUPS)) {
        const resetChoices = () => { choiceLimits[kind] = 36; renderChoices(kind); };
        $(kind + '-search').addEventListener('input', resetChoices);
        $(kind + '-category').addEventListener('change', resetChoices);
        on(kind + '-more', () => { choiceLimits[kind] += 36; renderChoices(kind); });
    }
    $('detail-search').addEventListener('input', filterDetails);
    $('detail-filled').addEventListener('change', filterDetails);
    on('expand-details', () => { for (const group of DETAIL_GROUPS) { const element = $('detail-group-' + group.id); if (!element.hidden) element.open = true; } });
    on('collapse-details', () => { for (const group of DETAIL_GROUPS) $('detail-group-' + group.id).open = false; });
    $('detail-jump').addEventListener('change', () => {
        const id = $('detail-jump').value; if (!id) return;
        $('detail-search').value = ''; $('detail-filled').checked = false; filterDetails();
        const target = $('detail-group-' + id); target.open = true;
        const scroller = $('create-scroll');
        scroller.scrollTo({ top: target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop, behavior: 'instant' });
        target.querySelector('summary').focus(); $('detail-jump').value = '';
    });
    on('clear-details', () => {
        if (detailUndo) { state.form.details = { ...detailUndo }; detailUndo = null; status('已恢复清空前的人物细节。'); }
        else {
            if (!Object.keys(getDetails(state.form)).length) { status('人物细节尚未填写。'); return; }
            detailUndo = { ...state.form.details }; state.form.details = {}; status('已清空细节，点击“撤销清空”可以恢复。编辑器内容已保留。');
        }
        restoreDetailInputs(); persist();
    });
    for (const part of ['create', 'editor', 'drafts']) on(`nav-${part}`, () => goToPart(part));
    on('show-editor', () => setEditorView(false));
    on('show-preview', () => setEditorView(true));
    $('draft-search').addEventListener('input', renderDrafts);
    on('generate', generate); on('install', installPersona);
    on('template', async () => {
        if (busy) return;
        setBusy(true);
        try {
            const refs = await references.getLocal();
            refs.cardType = appliedCardType(refs.profile, state.cardTypeOverride);
            replaceEditor(makeTemplate(state.form, refs));
            revealEditor();
            status('已载入中文模板，可编辑后保存，或让 AI 进一步完善。');
        } finally { setBusy(false); }
    });
    on('new', () => { snapshot(readEditor()); setEditor({}); setEditorView(false); $('name').value = ''; state.form.name = ''; clearAvatar(); persist(); goToPart('create', true); status('已新建，上一份有效内容已存入草稿。'); });
    on('save', () => { snapshot(normalizePersona(readEditor())); status('已保存草稿。'); });
    on('refresh', refreshPersonas);
    on('download-output', () => {
        if (!state.lastOutput) throw new Error('尚无可下载的模型输出。');
        download(state.lastOutput, 'persona-forge_model_output.txt', 'text/plain;charset=utf-8');
    });
    on('load-existing', async () => {
        const key = $('existing').value; if (!key) throw new Error('请先选择一个用户设定。');
        const power = await powerSettings(); const descriptor = power.persona_descriptions?.[key] || {};
        replaceEditor({ name: power.personas[key], title: descriptor.title || '', description: descriptor.description || '' });
        $('name').value = power.personas[key]; state.form.name = power.personas[key]; queueSave(); clearAvatar(); setEditorView(false); goToPart('editor', true);
        status('已读取为草稿；新增时会创建另一份用户设定。头像可另行选择。');
    });
    on('copy', async () => {
        const p = normalizePersona(readEditor());
        if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(p.description); status('已复制描述。'); }
        else { $('description').focus(); $('description').select(); if (!document.execCommand('copy')) throw new Error('浏览器不允许自动复制，请长按描述框手动复制。'); status('已复制描述。'); }
    });
    on('export', () => { const p = normalizePersona(readEditor()); download(JSON.stringify(toNativeBackup(p), null, 2), `${safeFilename(p.name)}_persona.json`, 'application/json'); status('已导出，可在酒馆用户设定管理中“恢复”。'); });
    on('txt', () => { const p = normalizePersona(readEditor()); download(`${p.name}\n${p.title}\n\n${p.description}`, `${safeFilename(p.name)}_persona.txt`, 'text/plain;charset=utf-8'); });
    on('import', () => $('file').click());
    $('file').addEventListener('change', () => guard(async () => {
        const file = $('file').files[0]; $('file').value = ''; if (!file) return;
        if (file.size > 2 * 1024 * 1024) throw new Error('JSON 文件请小于2 MB。');
        const items = parseImport(await file.text()); if (!items.length) throw new Error('文件中没有可导入设定。');
        snapshot(readEditor());
        for (const p of items.slice().reverse()) snapshot(p);
        setEditor(items[0]); setEditorView(false); clearAvatar(); revealEditor(); status(`已读取${items.length}条设定到草稿（最多保留50条），首条已载入编辑器。尚未新增到酒馆。`);
    }));
    $('avatar').addEventListener('change', () => guard(async () => {
        const file = $('avatar').files[0]; if (!file) return;
        clearAvatar();
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) throw new Error('请选择不超过5 MB的PNG、JPEG或WebP图片。');
        const test = new Image(), url = URL.createObjectURL(file);
        try { test.src = url; await test.decode(); } catch { URL.revokeObjectURL(url); throw new Error('图片无法解码，请重新选择。'); }
        imageFile = file; imageURL = url; $('avatar-preview').src = url; $('avatar-preview').hidden = false;
    }));
    on('clear-avatar', clearAvatar);
    root.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
        if (e.key === 'Tab') {
            const focusable = [...root.querySelectorAll('button,input,textarea,select,summary')].filter(el => !el.disabled && el.getClientRects().length);
            const first = focusable[0], last = focusable.at(-1);
            if (e.shiftKey && root.getRootNode().activeElement === first) { e.preventDefault(); last?.focus(); }
            else if (!e.shiftKey && root.getRootNode().activeElement === last) { e.preventDefault(); first?.focus(); }
        }
    });
    const host = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (host) {
        const entry = document.createElement('div'); entry.className = 'pf-entry';
        const title = document.createElement('strong'); title.textContent = '用户设定工坊 · Persona Forge';
        const launch = document.createElement('button'); launch.type = 'button'; launch.className = 'menu_button'; launch.textContent = '打开用户设定生成器'; launch.addEventListener('click', open);
        entry.append(title, launch); host.append(entry);
    }
    const c = context();
    if (c.SlashCommandParser && c.SlashCommand) c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({ name: 'persona-forge', callback: async () => { open(); return ''; }, helpString: '打开用户设定生成器。' }));
}
function clearAvatar() {
    imageFile = null; if (imageURL) URL.revokeObjectURL(imageURL); imageURL = ''; $('avatar').value = ''; $('avatar-preview').removeAttribute('src'); $('avatar-preview').hidden = true;
}
// APP_READY replays for late subscribers; a single mount guard supports both loader generations.
if (globalThis.SillyTavern?.getContext) {
    const c = context(), events = c.eventTypes || c.event_types;
    if (c.eventSource && events?.APP_READY) c.eventSource.on(events.APP_READY, initialize);
    else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initialize, { once: true });
    else initialize();
}
