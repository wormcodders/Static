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
  const MSHOTS_PREFIX = 'https://s.wordpress.com/mshots/';
  const PREVIEW_RETRY_DELAY = 9000;
  const PREVIEW_MAX_RETRIES = 2;
  let toastTimer;
  let previewTimer;
  let previewRetryTimer;
  let previewToken = 0;
  let pendingDestination = '';
  let pendingIcon = null;
  let clearIconOnSave = false;

  function readJSON(key, fallback) {
    try { const value = JSON.parse(localStorage.getItem(key)); return value ?? fallback; }
    catch { return fallback; }
  }
  let bookmarks = [];
  let settings = {title:DEFAULT_TITLE,icon:''};
  let revision = 0;
  let loaded = false;
  let saving = false;
  let legacyImported = false;
  const defaultFavicon = $('#dynamic-favicon')?.href;

  function setStatus(message, isError=false) {
    const target = $(isAdmin ? '#storage-status' : '#wall-status');
    if (!target) return;
    target.textContent = message;
    target.classList.toggle('hidden', !message);
    target.classList.toggle('storage-error', isError);
  }
  function setAdminBusy(busy) {
    if (!isAdmin) return;
    $$('#bookmark-form input, #bookmark-form select, #bookmark-form button, #settings-form input, #settings-form button, #manage-list button, #import-browser').forEach(input => { input.disabled=busy; });
    $$('.manage-row').forEach(row => { row.draggable=!busy; });
    if (!busy) renderManageList();
  }
  async function requestState(payload) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(),25000);
    try {
      const response = await fetch(payload ? '/admin/api/site' : '/api/site', {
        method:payload ? 'POST' : 'GET', credentials:'same-origin', cache:'no-store', signal:controller.signal,
        ...(payload ? {headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)} : {})
      });
      const raw = await response.text();
      let data = null;
      if (raw) {
        try { data = JSON.parse(raw); }
        catch {
          if (response.status === 404) {
            throw new Error('The shared storage API (/api/site) was not found (HTTP 404). Deploy this app as a Python Web Service running server.py rather than a Static Site.');
          }
          throw new Error(`The server returned a non-JSON response (HTTP ${response.status || 'unknown'}). Check that server.py is running and inspect the server logs.`);
        }
      }
      if (!response.ok) { const error = new Error(data?.error || `The shared wall request failed (HTTP ${response.status}).`); error.status=response.status; throw error; }
      if (!data || !Array.isArray(data.bookmarks) || !data.settings || !Number.isInteger(data.revision)) throw new Error('The server returned invalid site data.');
      return data;
    } catch(error) {
      if (error.name === 'AbortError' || error instanceof TypeError) throw new Error('Could not reach shared storage. Check your connection and try again.');
      throw error;
    } finally { clearTimeout(timeout); }
  }
  function adoptState(data) {
    bookmarks=data.bookmarks; settings=data.settings; revision=data.revision; loaded=true;
    updateIdentity(); renderWall(); renderManageList(); updateImportNotice();
    $('#bookmark-grid')?.setAttribute('aria-busy','false');
  }
  async function loadSite() {
    setAdminBusy(true);
    try {
      adoptState(await requestState());
      if (isAdmin) loadSettingsForm();
      setStatus('');
    } catch(error) { setStatus(`${error.message} Reload this page to retry.`,true); }
    finally { setAdminBusy(!loaded); }
  }
  async function saveSite(nextBookmarks=bookmarks,nextSettings=settings) {
    if (!loaded || saving) return false;
    saving=true; setAdminBusy(true); setStatus('Saving shared dashboard…');
    try {
      adoptState(await requestState({bookmarks:nextBookmarks,settings:nextSettings,revision}));
      setStatus(''); return true;
    } catch(error) {
      if (error.status === 409) {
        try { adoptState(await requestState()); }
        catch { loaded=false; error.message='The wall changed in another admin tab, but the latest data could not be loaded. Your input is still here. Reload before saving again.'; }
      }
      setStatus(error.message,true); showToast(error.message); return false;
    } finally { saving=false; setAdminBusy(!loaded); }
  }
  function legacyBookmarks() {
    const value=readJSON(BOOKMARK_KEY,[]);
    return Array.isArray(value) ? value.filter(item => item && !String(item.id || '').startsWith('sample-')) : [];
  }
  function legacyImage(value,maxBytes=Infinity) {
    if (typeof value !== 'string' || value.length>650*1024) return '';
    const match=/^data:image\/(png|jpeg|webp|x-icon|vnd\.microsoft\.icon);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!match) return '';
    try {
      const raw=atob(match[2]);
      if (raw.length>maxBytes) return '';
      const valid={png:raw.startsWith('\x89PNG\r\n\x1a\n'),jpeg:raw.startsWith('\xff\xd8\xff'),webp:raw.startsWith('RIFF') && raw.slice(8,12)==='WEBP','x-icon':raw.startsWith('\x00\x00\x01\x00'),'vnd.microsoft.icon':raw.startsWith('\x00\x00\x01\x00')}[match[1]];
      return valid ? value : '';
    } catch { return ''; }
  }
  function updateImportNotice() {
    if (!isAdmin) return;
    const old=legacyBookmarks();
    const fresh=old.filter(item => !bookmarks.some(saved => saved.url === item.url));
    const oldSettings=readJSON(SETTINGS_KEY,{});
    const hasIdentity=revision === 0 && oldSettings && (oldSettings.title || oldSettings.icon);
    const visible=!legacyImported && (fresh.length > 0 || hasIdentity);
    $('#browser-import').classList.toggle('hidden',!visible);
    $('#import-summary').textContent=`${fresh.length} saved link${fresh.length === 1 ? '' : 's'} can be published for everyone.${hasIdentity ? ' Your saved site title and icon can be imported too.' : ' Existing shared links and site identity will be kept.'}`;
  }
  async function importBrowserData() {
    if (!loaded || saving) return;
    const additions=[];
    let skipped=0;
    let resetImages=0;
    for (const old of legacyBookmarks()) {
      let url;
      try { url=normalizeURL(old.url); } catch { skipped++; continue; }
      if (bookmarks.some(item => item.url === url) || additions.some(item => item.url === url)) continue;
      const image=legacyImage(old.image);
      if (old.image && !image) resetImages++;
      additions.push({id:`import-${Date.now()}-${additions.length}`,url,title:String(old.title || hostOf(url)).slice(0,70),ratio:safeRatios.has(old.ratio)?old.ratio:'4/3',advisory:Boolean(old.advisory),image});
    }
    let nextSettings=settings;
    if (revision === 0) {
      const old=readJSON(SETTINGS_KEY,{});
      if (old && typeof old === 'object') nextSettings={title:typeof old.title === 'string' ? old.title.trim().slice(0,42) || DEFAULT_TITLE : DEFAULT_TITLE,icon:legacyImage(old.icon,MAX_ICON_BYTES)};
    }
    if (!window.confirm(`Publish ${additions.length} browser bookmark${additions.length === 1 ? '' : 's'} to the shared wall for everyone? Existing shared links will be kept.${revision === 0 ? ' The saved browser site identity will also be imported if available.' : ''}${skipped ? ` ${skipped} invalid link(s) will be skipped.` : ''}${resetImages ? ` ${resetImages} unsupported saved image(s) will use automatic previews.` : ''}`)) return;
    if (await saveSite([...additions,...bookmarks],nextSettings)) {
      legacyImported=true; updateImportNotice(); loadSettingsForm(); showToast('Browser bookmarks are now shared with everyone.');
    }
  }
  function hostOf(url) { try { return new URL(url).hostname.replace(/^www\./,''); } catch { return ''; } }
  function normalizeURL(value) {
    let url;
    try { url = new URL(value.trim()); } catch { throw new Error('Add a complete website address to continue.'); }
    if (!['http:','https:'].includes(url.protocol)) throw new Error('Please use a link that starts with http or https.');
    return url.href;
  }
  function screenshotURL(url,width=900) { return `https://s.wordpress.com/mshots/v1/${encodeURIComponent(url)}?w=${width}`; }
  function isMshotsPlaceholder(img) { return img.src.startsWith(MSHOTS_PREFIX) && img.naturalWidth === 400 && img.naturalHeight === 300; }
  function retryScreenshotURL(src) {
    try { const parsed=new URL(src); parsed.searchParams.set('retry',String(Date.now())); return parsed.href; }
    catch { return src; }
  }
  function bindThumbnail(img,onFallback) {
    let retries=PREVIEW_MAX_RETRIES;
    let timer=0;
    img.addEventListener('load',() => {
      if (retries>0 && isMshotsPlaceholder(img)) {
        retries--;
        clearTimeout(timer);
        timer=setTimeout(() => { if (img.isConnected) img.src=retryScreenshotURL(img.src); },PREVIEW_RETRY_DELAY);
      }
    });
    img.addEventListener('error',() => { clearTimeout(timer); onFallback(); });
  }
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
    if (favicon) favicon.href = settings.icon || defaultFavicon;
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
          <span class="card-cover"><span class="cover-fallback">✳</span><img src="${esc(image)}" alt="Preview of ${esc(title)}" loading="lazy" referrerpolicy="no-referrer" />${item.advisory ? '<span class="advisory-badge">18+</span>' : ''}<span class="card-domain">${esc(title)}</span></span>
          <span class="lace-frame" aria-hidden="true"><span class="lace-side lace-side-left"></span><span class="lace-side lace-side-right"></span></span>
          <span class="lingerie-accent lingerie-accent-bra" aria-hidden="true"></span>
          <span class="lingerie-accent lingerie-accent-brief" aria-hidden="true"></span>
        </button>
      </article>`;
    }).join('');
    $$('.card-cover img',grid).forEach(img => bindThumbnail(img,() => img.parentElement?.classList.add('no-image')));
    $$('.card-open',grid).forEach(button => button.addEventListener('click',() => openBookmark(button.dataset.openId)));
  }
  function renderManageList() {
    const list = $('#manage-list');
    if (!list) return;
    $('#manage-count').textContent = String(bookmarks.length).padStart(2,'0');
    list.innerHTML = bookmarks.map((item,index) => {
      const host = hostOf(item.url);
      const image = item.image || screenshotURL(item.url,220);
      return `<div class="manage-row" draggable="true" data-row-id="${esc(item.id)}"><div class="manage-thumb"><img src="${esc(image)}" alt="" loading="lazy" referrerpolicy="no-referrer" /></div><div class="manage-info"><strong>${esc(item.title || host)}</strong><small>${esc(host)} · ${safeRatios.has(item.ratio) ? item.ratio.replace('/',' : ') : '4 : 3'}</small></div>${item.advisory ? '<span class="manage-adult">18+</span>' : ''}<div class="manage-actions"><button type="button" data-move="-1" data-move-id="${esc(item.id)}" aria-label="Move ${esc(item.title || host)} up" ${index===0?'disabled':''}>↑</button><button type="button" data-move="1" data-move-id="${esc(item.id)}" aria-label="Move ${esc(item.title || host)} down" ${index===bookmarks.length-1?'disabled':''}>↓</button><button type="button" data-edit-id="${esc(item.id)}" aria-label="Edit ${esc(item.title || host)}">✎</button><button type="button" data-delete-id="${esc(item.id)}" aria-label="Remove ${esc(item.title || host)}">×</button></div></div>`;
    }).join('');
    $$('.manage-thumb img',list).forEach(img => bindThumbnail(img,() => { const thumb=img.parentElement; img.remove(); if (thumb) thumb.textContent='✳'; }));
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
  async function moveBookmark(id,direction) {
    if (!loaded || saving) return;
    const from = bookmarks.findIndex(item => item.id === id);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= bookmarks.length) return;
    const next=[...bookmarks];
    [next[from],next[to]] = [next[to],next[from]];
    await saveSite(next);
  }
  async function reorderBookmarks(movedId,targetId) {
    if (!loaded || saving) return;
    if (!movedId || movedId === targetId) return;
    const from = bookmarks.findIndex(item => item.id === movedId);
    const to = bookmarks.findIndex(item => item.id === targetId);
    if (from < 0 || to < 0) return;
    const next=[...bookmarks];
    const [moved] = next.splice(from,1); next.splice(to,0,moved);
    await saveSite(next);
  }
  function renderIconPreview(icon) {
    const preview = $('#icon-preview');
    if (!preview) return;
    preview.innerHTML = icon ? `<img src="${esc(icon)}" alt="Website icon preview" />` : '<span>✳</span>';
  }
  function setPreviewLabel(text) {
    const label = $('.preview-copy span');
    if (label) label.textContent = text;
  }
  function clearPreviewTimers() {
    clearTimeout(previewTimer);
    clearTimeout(previewRetryTimer);
  }
  function setPreview(src,retriesLeft=PREVIEW_MAX_RETRIES) {
    clearTimeout(previewRetryTimer);
    const token = ++previewToken;
    const image = $('#preview-image');
    const fallback = $('#preview-fallback');
    image.onload = null;
    image.onerror = null;
    image.removeAttribute('src');
    setPreviewLabel(src.startsWith(MSHOTS_PREFIX) && retriesLeft < PREVIEW_MAX_RETRIES ? 'GENERATING PREVIEW…' : 'PAGE PREVIEW');
    image.onload = () => {
      if (token !== previewToken) return;
      if (retriesLeft > 0 && isMshotsPlaceholder(image)) {
        image.classList.add('hidden');
        fallback.classList.remove('hidden');
        setPreviewLabel('GENERATING PREVIEW (RELOADING IN 9S)…');
        previewRetryTimer = setTimeout(() => {
          if (token !== previewToken) return;
          setPreview(retryScreenshotURL(src),retriesLeft - 1);
        },PREVIEW_RETRY_DELAY);
        return;
      }
      setPreviewLabel('PAGE PREVIEW');
      image.classList.remove('hidden');
      fallback.classList.add('hidden');
    };
    image.onerror = () => {
      if (token !== previewToken) return;
      setPreviewLabel('PAGE PREVIEW');
      image.classList.add('hidden');
      fallback.classList.remove('hidden');
    };
    image.classList.add('hidden');
    fallback.classList.remove('hidden');
    image.src = src;
  }
  function schedulePreview() {
    clearPreviewTimers();
    previewToken++;
    setPreviewLabel('PAGE PREVIEW');
    const raw = $('#url-input').value.trim();
    if (!raw) { $('#preview-title').textContent='Waiting on a URL'; $('#preview-image').classList.add('hidden'); $('#preview-fallback').classList.remove('hidden'); return; }
    let url;
    try { url = normalizeURL(raw); } catch { $('#preview-title').textContent='Add a complete website address'; $('#preview-image').classList.add('hidden'); $('#preview-fallback').classList.remove('hidden'); return; }
    $('#preview-title').textContent = $('#title-input').value.trim() || hostOf(url);
    previewTimer = setTimeout(() => setPreview(screenshotURL(url,550)),500);
  }
  function resetLinkForm() {
    const form = $('#bookmark-form');
    if (!form) return;
    clearPreviewTimers();
    previewToken++;
    setPreviewLabel('PAGE PREVIEW');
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
  async function deleteBookmark(id) {
    if (!loaded || saving) return;
    const item=bookmarks.find(entry=>entry.id===id);
    if (!item || !window.confirm(`Remove “${item.title || hostOf(item.url)}” from the wall?`)) return;
    if (await saveSite(bookmarks.filter(entry=>entry.id!==id))) {
      if ($('#edit-id').value === id) resetLinkForm();
      showToast('Removed from the shared wall.');
    }
  }
  function loadSettingsForm() {
    $('#site-title-input').value=settings.title;
    renderIconPreview(settings.icon);
  }

  updateIdentity();
  if (isAdmin) {
    $('#import-browser').addEventListener('click',importBrowserData);
    $('#settings-form').addEventListener('submit',async event => {
      event.preventDefault();
      const next={...settings,title:$('#site-title-input').value.trim().slice(0,42) || DEFAULT_TITLE};
      if (pendingIcon !== null) next.icon=pendingIcon;
      else if (clearIconOnSave) next.icon='';
      if (await saveSite(bookmarks,next)) {
        pendingIcon=null; clearIconOnSave=false;
        renderIconPreview(settings.icon); showToast('Site identity is now updated for everyone.');
      }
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
    $('#bookmark-form').addEventListener('submit',async event => {
      event.preventDefault();
      let url;
      try { url=normalizeURL($('#url-input').value); } catch(error) { showToast(error.message); $('#url-input').focus(); return; }
      const editId=$('#edit-id').value;
      if (bookmarks.some(item => item.url===url && item.id!==editId)) { showToast('That link is already on your wall.'); return; }
      const previous=bookmarks.find(item=>item.id===editId);
      const ratio=$('#ratio-input').value;
      const item={id:editId || `link-${Date.now()}-${Math.random().toString(36).slice(2,8)}`,url,title:($('#title-input').value.trim() || hostOf(url)).slice(0,70),ratio:safeRatios.has(ratio)?ratio:'4/3',advisory:$('#advisory-input').checked,image:previous?.image || ''};
      const next=previous ? bookmarks.map(entry=>entry.id===editId?item:entry) : [item,...bookmarks];
      if (await saveSite(next)) { resetLinkForm(); showToast(previous?'Your changes are saved for everyone.':'Added to the shared wall.'); }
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
  loadSite();
})();
