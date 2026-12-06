(() => {
  const BOOKMARK_KEY = 'velvet-bookmarks-v1';
  const SETTINGS_KEY = 'velvet-site-settings-v1';
  const DEFAULT_TITLE = 'Velvet';
  const DEFAULT_ICON = '✳';
  const MAX_ICON_BYTES = 450 * 1024;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const esc = (value = '') => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const isAdmin = document.body.dataset.route === 'admin';
  const safeRatios = new Set(['4/3','1/1','16/9','3/4']);
  let toastTimer;
  let previewTimer;
  let pendingDestination = '';
  let pendingIcon = null;
  let clearIconOnSave = false;

  function readJSON(key, fallback) {
    try { const value = JSON.parse(localStorage.getItem(key)); return value ?? fallback; }
    catch { return fallback; }
  }
  let bookmarks = readJSON(BOOKMARK_KEY, []);
  if (!Array.isArray(bookmarks)) bookmarks = [];
  const beforeMigration = bookmarks.length;
  bookmarks = bookmarks.filter(item => item && !String(item.id || '').startsWith('sample-')).map(item => ({...item, ratio: safeRatios.has(item.ratio) ? item.ratio : '4/3'}));
  let settings = readJSON(SETTINGS_KEY, {});
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
  settings = { title: typeof settings.title === 'string' && settings.title.trim() ? settings.title.trim().slice(0,42) : DEFAULT_TITLE, icon: typeof settings.icon === 'string' && /^data:image\/(png|jpeg|webp|x-icon|vnd\.microsoft\.icon);base64,/i.test(settings.icon) && settings.icon.length < MAX_ICON_BYTES * 1.5 ? settings.icon : '' };

  function saveBookmarks() {
    try { localStorage.setItem(BOOKMARK_KEY, JSON.stringify(bookmarks)); }
    catch { showToast('This browser could not save your links.'); }
  }
  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
    catch { showToast('This browser could not save your site settings.'); }
  }
  function hostOf(url) { try { return new URL(url).hostname.replace(/^www\./,''); } catch { return ''; } }
  function normalizeURL(value) {
    let url;
    try { url = new URL(value.trim()); } catch { throw new Error('Add a complete website address to continue.'); }
    if (!['http:','https:'].includes(url.protocol)) throw new Error('Please use a link that starts with http or https.');
    return url.href;
  }
  function screenshotURL(url,width=900) { return `https://s.wordpress.com/mshots/v1/${encodeURIComponent(url)}?w=${width}`; }
  function showToast(message) {
    const toast = $('#toast');
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'),2600);
  }
  function updateIdentity() {
    $$('.site-brand #site-name').forEach(el => { el.textContent = settings.title; });
    document.title = `${settings.title} · ${isAdmin ? 'Admin' : 'Bookmarks'}`;
    const favicon = $('#dynamic-favicon');
    if (favicon && settings.icon) favicon.href = settings.icon;
    $$('.site-icon').forEach(slot => {
      slot.innerHTML = settings.icon ? `<img src="${esc(settings.icon)}" alt="" />` : `<span class="default-icon">${DEFAULT_ICON}</span>`;
    });
  }
  function renderWall() {
    const grid = $('#bookmark-grid');
    if (!grid) return;
    grid.innerHTML = bookmarks.map((item,index) => {
      const host = hostOf(item.url);
      const title = item.title || host;
      const ratio = safeRatios.has(item.ratio) ? item.ratio : '4/3';
      const image = item.image || screenshotURL(item.url);
      return `<article class="bookmark-card" style="--tile-ratio:${ratio};animation-delay:${Math.min(index,10)*35}ms">
        <button class="card-open" data-open-id="${esc(item.id)}" aria-label="Open ${esc(title)}${item.advisory ? ', 18 plus advisory' : ''}">
          <span class="card-cover"><span class="cover-fallback">✳</span><img src="${esc(image)}" alt="Preview of ${esc(title)}" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentElement.classList.add('no-image')" />${item.advisory ? '<span class="advisory-badge">18+</span>' : ''}<span class="card-domain">${esc(title)}</span></span>
          <span class="lace-frame" aria-hidden="true"><span class="lace-side lace-side-left"></span><span class="lace-side lace-side-right"></span></span>
          <span class="lingerie-accent lingerie-accent-bra" aria-hidden="true"></span>
          <span class="lingerie-accent lingerie-accent-brief" aria-hidden="true"></span>
        </button>
      </article>`;
    }).join('');
    $$('.card-open',grid).forEach(button => button.addEventListener('click',() => openBookmark(button.dataset.openId)));
  }
  function renderManageList() {
    const list = $('#manage-list');
    if (!list) return;
    $('#manage-count').textContent = String(bookmarks.length).padStart(2,'0');
    list.innerHTML = bookmarks.map((item,index) => {
      const host = hostOf(item.url);
      const image = item.image || screenshotURL(item.url,220);
      return `<div class="manage-row" draggable="true" data-row-id="${esc(item.id)}"><div class="manage-thumb"><img src="${esc(image)}" alt="" loading="lazy" onerror="this.remove();this.parentElement.textContent='✳'" /></div><div class="manage-info"><strong>${esc(item.title || host)}</strong><small>${esc(host)} · ${safeRatios.has(item.ratio) ? item.ratio.replace('/',' : ') : '4 : 3'}</small></div>${item.advisory ? '<span class="manage-adult">18+</span>' : ''}<div class="manage-actions"><button type="button" data-move="-1" data-move-id="${esc(item.id)}" aria-label="Move ${esc(item.title || host)} up" ${index===0?'disabled':''}>↑</button><button type="button" data-move="1" data-move-id="${esc(item.id)}" aria-label="Move ${esc(item.title || host)} down" ${index===bookmarks.length-1?'disabled':''}>↓</button><button type="button" data-edit-id="${esc(item.id)}" aria-label="Edit ${esc(item.title || host)}">✎</button><button type="button" data-delete-id="${esc(item.id)}" aria-label="Remove ${esc(item.title || host)}">×</button></div></div>`;
    }).join('');
    $$('[data-edit-id]',list).forEach(button => button.addEventListener('click',() => editBookmark(button.dataset.editId)));
    $$('[data-delete-id]',list).forEach(button => button.addEventListener('click',() => deleteBookmark(button.dataset.deleteId)));
    $$('[data-move-id]',list).forEach(button => button.addEventListener('click',() => moveBookmark(button.dataset.moveId,Number(button.dataset.move))));
    $$('.manage-row',list).forEach(row => {
      row.addEventListener('dragstart',event => { event.dataTransfer.setData('text/plain',row.dataset.rowId); event.dataTransfer.effectAllowed='move'; row.classList.add('dragging'); });
      row.addEventListener('dragend',() => row.classList.remove('dragging'));
      row.addEventListener('dragover',event => { event.preventDefault(); row.classList.add('drag-over'); });
      row.addEventListener('dragleave',() => row.classList.remove('drag-over'));
      row.addEventListener('drop',event => {
        event.preventDefault(); row.classList.remove('drag-over'); reorderBookmarks(event.dataTransfer.getData('text/plain'),row.dataset.rowId);
      });
    });
  }
  function openBookmark(id) {
    const item = bookmarks.find(entry => entry.id === id);
    if (!item) return;
    let url;
    try { url = normalizeURL(item.url); } catch { showToast('This saved link is not a valid website address.'); return; }
    if (!item.advisory) { window.open(url,'_blank','noopener,noreferrer'); return; }
    pendingDestination = url;
    $('#age-dialog').showModal();
    $('#dialog-cancel').focus();
  }
  function moveBookmark(id,direction) {
    const from = bookmarks.findIndex(item => item.id === id);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= bookmarks.length) return;
    [bookmarks[from],bookmarks[to]] = [bookmarks[to],bookmarks[from]];
    saveBookmarks(); renderWall(); renderManageList();
  }
  function reorderBookmarks(movedId,targetId) {
    if (!movedId || movedId === targetId) return;
    const from = bookmarks.findIndex(item => item.id === movedId);
    const to = bookmarks.findIndex(item => item.id === targetId);
    if (from < 0 || to < 0) return;
    const [moved] = bookmarks.splice(from,1); bookmarks.splice(to,0,moved);
    saveBookmarks(); renderWall(); renderManageList();
  }
  function renderIconPreview(icon) {
    const preview = $('#icon-preview');
    if (!preview) return;
    preview.innerHTML = icon ? `<img src="${esc(icon)}" alt="Website icon preview" />` : '<span>✳</span>';
  }
  function setPreview(src) {
    const image = $('#preview-image');
    const fallback = $('#preview-fallback');
    image.classList.remove('hidden'); fallback.classList.add('hidden');
    image.src = src;
    image.onload = () => { image.classList.remove('hidden'); fallback.classList.add('hidden'); };
    image.onerror = () => { image.classList.add('hidden'); fallback.classList.remove('hidden'); };
  }
  function schedulePreview() {
    clearTimeout(previewTimer);
    const raw = $('#url-input').value.trim();
    if (!raw) { $('#preview-title').textContent='Waiting on a URL'; $('#preview-image').classList.add('hidden'); $('#preview-fallback').classList.remove('hidden'); return; }
    let url;
    try { url = normalizeURL(raw); } catch { $('#preview-title').textContent='Add a complete website address'; return; }
    $('#preview-title').textContent = $('#title-input').value.trim() || hostOf(url);
    previewTimer = setTimeout(() => setPreview(screenshotURL(url,550)),500);
  }
  function resetLinkForm() {
    const form = $('#bookmark-form');
    if (!form) return;
    form.reset(); $('#edit-id').value=''; $('#ratio-input').value='4/3';
    $('#link-form-heading').innerHTML='Add a <em>link.</em>';
    $('#save-button').innerHTML='Add to the wall <span>↗</span>';
    $('#cancel-edit').classList.add('hidden');
    $('#preview-image').classList.add('hidden'); $('#preview-fallback').classList.remove('hidden'); $('#preview-title').textContent='Waiting on a URL';
  }
  function editBookmark(id) {
    const item = bookmarks.find(entry => entry.id === id);
    if (!item) return;
    $('#edit-id').value=item.id; $('#url-input').value=item.url; $('#title-input').value=item.title || '';
    $('#ratio-input').value=safeRatios.has(item.ratio) ? item.ratio : '4/3'; $('#advisory-input').checked=Boolean(item.advisory);
    $('#link-form-heading').innerHTML='Edit a <em>link.</em>'; $('#save-button').innerHTML='Save changes <span>↗</span>'; $('#cancel-edit').classList.remove('hidden');
    $('#preview-title').textContent=item.title || hostOf(item.url); setPreview(item.image || screenshotURL(item.url,550));
    $('#url-input').focus();
    window.scrollTo({top:0,behavior:'smooth'});
  }
  function deleteBookmark(id) {
    const item=bookmarks.find(entry=>entry.id===id);
    if (!item || !window.confirm(`Remove “${item.title || hostOf(item.url)}” from the wall?`)) return;
    bookmarks=bookmarks.filter(entry=>entry.id!==id); saveBookmarks(); renderWall(); renderManageList(); showToast('Removed from the wall.');
  }
  function loadSettingsForm() {
    $('#site-title-input').value=settings.title;
    renderIconPreview(settings.icon);
  }

  if (beforeMigration !== bookmarks.length) saveBookmarks();
  updateIdentity();
  renderWall();
  if (isAdmin) {
    loadSettingsForm(); renderManageList();
    $('#settings-form').addEventListener('submit',event => {
      event.preventDefault();
      settings.title=$('#site-title-input').value.trim().slice(0,42) || DEFAULT_TITLE;
      if (pendingIcon !== null) settings.icon=pendingIcon;
      else if (clearIconOnSave) settings.icon='';
      pendingIcon=null; clearIconOnSave=false;
      saveSettings(); updateIdentity(); renderIconPreview(settings.icon); showToast('Your site identity is saved.');
    });
    $('#site-icon-input').addEventListener('change',event => {
      const file=event.currentTarget.files?.[0];
      if (!file) return;
      const allowed=['image/png','image/jpeg','image/webp','image/x-icon','image/vnd.microsoft.icon'];
      if (!allowed.includes(file.type) || file.size>MAX_ICON_BYTES) { event.currentTarget.value=''; showToast('Choose a PNG, JPG, WEBP, or ICO under 450 KB.'); return; }
      const reader=new FileReader();
      reader.onload=() => { pendingIcon=String(reader.result); clearIconOnSave=false; renderIconPreview(pendingIcon); };
      reader.onerror=() => showToast('That icon could not be read.');
      reader.readAsDataURL(file);
    });
    $('#clear-icon').addEventListener('click',() => { pendingIcon=''; clearIconOnSave=true; $('#site-icon-input').value=''; renderIconPreview(''); });
    $('#bookmark-form').addEventListener('submit',event => {
      event.preventDefault();
      let url;
      try { url=normalizeURL($('#url-input').value); } catch(error) { showToast(error.message); $('#url-input').focus(); return; }
      const editId=$('#edit-id').value;
      if (bookmarks.some(item => item.url===url && item.id!==editId)) { showToast('That link is already on your wall.'); return; }
      const previous=bookmarks.find(item=>item.id===editId);
      const ratio=$('#ratio-input').value;
      const item={id:editId || `link-${Date.now()}-${Math.random().toString(36).slice(2,8)}`,url,title:$('#title-input').value.trim() || hostOf(url),ratio:safeRatios.has(ratio)?ratio:'4/3',advisory:$('#advisory-input').checked,image:previous?.image || ''};
      if (previous) bookmarks=bookmarks.map(entry=>entry.id===editId?item:entry); else bookmarks.unshift(item);
      saveBookmarks(); renderWall(); renderManageList(); resetLinkForm(); showToast(previous?'Your changes are saved.':'Added to the wall.');
    });
    $('#url-input').addEventListener('input',schedulePreview);
    $('#title-input').addEventListener('input',() => { const raw=$('#url-input').value.trim(); if(raw) $('#preview-title').textContent=$('#title-input').value.trim() || hostOf(raw); });
    $('#cancel-edit').addEventListener('click',resetLinkForm);
  }
  $('#dialog-cancel')?.addEventListener('click',() => { pendingDestination=''; $('#age-dialog').close(); });
  $('#dialog-continue')?.addEventListener('click',() => {
    if (!pendingDestination) { $('#age-dialog').close(); return; }
    const destination=pendingDestination; pendingDestination=''; $('#age-dialog').close(); window.open(destination,'_blank','noopener,noreferrer');
  });
  $('#age-dialog')?.addEventListener('click',event => {
    if (event.target !== event.currentTarget) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) event.currentTarget.close();
  });
  $('#age-dialog')?.addEventListener('close',() => { pendingDestination=''; });
  $('#toast')?.addEventListener('click',event => event.currentTarget.classList.remove('show'));
})();
