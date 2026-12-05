import {
  ReviewBundleError, loadReviewBundle, exportReviewedBundle, finalizeBundle,
  resolveUnresolvedQuestion, rejectUnresolvedQuestion, detectImageType,
  sha256Hex, PRODUCTION_LIMITS, persistedStateMatches, readBlobArrayBuffer
} from './core.js';
import { createAutosaveCoordinator } from './autosave.js';
import { trimResourceUrlCache } from './resource-cache.js';
import { hasActiveMissingAnswer } from './review-filters.js';
import { createOperationGuard } from './operation-guard.js';
import { fullCrop, minimumCropSize, moveCrop, resizeCrop, cropToPixels, resolveCropSourceCandidates } from './crop.js';

const $ = id => document.getElementById(id);
const stickyReviewHeader = $('review-sticky');
if (stickyReviewHeader && typeof ResizeObserver !== 'undefined') {
  const updateStickyReviewHeight = () => document.documentElement.style.setProperty('--review-sticky-height', `${stickyReviewHeader.offsetHeight}px`);
  updateStickyReviewHeight();
  new ResizeObserver(updateStickyReviewHeight).observe(stickyReviewHeader);
}
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const blocking = (warnings = []) => warnings.filter(item => item.severity === 'blocking');
const inputSelector = 'input,textarea,select,[contenteditable="true"]';
let bundle = null, bundleFingerprint = null, visibleCases = [], index = 0, filter = 'all', coverageMode = false, revealAnswers = true, selectedSourcePath = null, loadGeneration = 0;
let indexes = null, urlCache = new Map(), saveTimer = null, saveChain = Promise.resolve(), saveVersion = 0, pendingSaveResolvers = [], saveInFlight = false;
let dirty = false, dirtyBeforeFingerprint = false, editRevision = 0, lastSavedRevision = 0, saveGeneration = 0;
let cropSession = null, cropSessionSequence = 0, cropDrag = null;
let cropSourceSelections = new Map();
let workspaceSplit = 1.35 / (1.35 + .85), workspaceDrag = null;
const WORKSPACE_MIN_PANE_WIDTH = 320;
let operationGuard;
let coverageView = 'list', galleryScroll = 0, galleryObserver = null, galleryToken = 0;
let viewerIndex = -1, viewerToken = 0, viewerZoom = 'fit', viewerReturnFocus = null;
let renderedCaseId = null;

function updateOperationUi(active) {
  const busy = Boolean(active);
  $('zip-input').disabled = busy;
  $('drop').classList.toggle('busy', busy);
  $('review-shell').setAttribute('aria-busy', String(busy));
  $('review-controls').setAttribute('aria-busy', String(busy));
  document.querySelectorAll('#review-shell button, #review-shell select, #review-shell input, #review-shell textarea, #review-controls button, #review-controls select, #review-controls input, #review-controls textarea').forEach(element => { element.disabled = busy; });
  if (!busy) { updateCropActionAvailability(); syncCoverageToolbar(); }
}

operationGuard = createOperationGuard(() => ({ generation: loadGeneration, bundle }), updateOperationUi);

function rebuildIndexes() {
  if (!bundle) { indexes = null; return; }
  const byCase = new Map(bundle.manifest.cases.map(item => [item.id, item]));
  const byAsset = new Map(bundle.manifest.assets.map(item => [item.id, item]));
  const byPath = new Map(bundle.manifest.assets.filter(item => item.path).map(item => [item.path, item]));
  const byPrompt = new Map(bundle.manifest.questionPrompts.map(item => [item.id, item]));
  const byQuestion = new Map(bundle.manifest.caseQuestions.map(item => [item.id, item]));
  const topics = new Set(bundle.manifest.topics.map(item => item.id));
  const caseAssetRelations = new Map(), caseAssetRelationByKey = new Map(), caseQuestionRelations = new Map();
  for (const relation of bundle.manifest.caseAssets) { if (!caseAssetRelations.has(relation.caseId)) caseAssetRelations.set(relation.caseId, []); caseAssetRelations.get(relation.caseId).push(relation); }
  for (const relation of bundle.manifest.caseAssets) caseAssetRelationByKey.set(`${relation.caseId}\u0000${relation.assetId}`, relation);
  for (const relation of bundle.manifest.caseQuestions) { if (!caseQuestionRelations.has(relation.caseId)) caseQuestionRelations.set(relation.caseId, []); caseQuestionRelations.get(relation.caseId).push(relation); }
  for (const relations of caseAssetRelations.values()) relations.sort((a, b) => a.displayOrder - b.displayOrder);
  const reviewCases = new Map(bundle.reviewMap.cases.map(item => [item.caseId, item]));
  const reviewAssets = new Map(), reviewAssetsById = new Map(), reviewQuestions = new Map();
  for (const review of bundle.reviewMap.cases) { reviewAssets.set(review.caseId, new Map(review.assets.map(item => [item.assetId, item]))); reviewQuestions.set(review.caseId, new Map(review.questions.map(item => [item.caseQuestionId, item]))); }
  for (const review of bundle.reviewMap.cases) { for (const item of review.assets) reviewAssetsById.set(item.assetId, item); }
  const coverage = new Map(bundle.reviewMap.sourceCoverage.map(item => [`${item.sourceId}:${item.page}`, item]));
  const sources = new Map(bundle.reviewMap.sourceFiles.map(item => [item.sourceId, item]));
  const unresolved = new Map(), unresolvedPending = new Map();
  for (const item of bundle.reviewMap.unresolvedQuestions) { if (!unresolved.has(item.caseId)) unresolved.set(item.caseId, []); unresolved.get(item.caseId).push(item); }
  for (const [caseId, items] of unresolved) unresolvedPending.set(caseId, items.filter(item => !item.resolvedCaseQuestionId));
  const caseFlags = new Map();
  for (const review of bundle.reviewMap.cases) {
    const assets = review.assets, questions = review.questions, pending = unresolvedPending.get(review.caseId) ?? [];
    caseFlags.set(review.caseId, {
      blocking: blocking(review.warnings).length > 0 || assets.some(item => blocking(item.warnings).length > 0) || questions.some(item => blocking(item.warnings).length > 0),
      low: review.confidence === 'low' || assets.some(item => item.confidence === 'low') || questions.some(item => item.confidence === 'low'),
      image: assets.some(item => item.warnings.length > 0),
      missing: hasActiveMissingAnswer(pending),
      unresolved: pending.some(item => item.reviewStatus !== 'rejected')
    });
  }
  indexes = { byCase, byAsset, byPath, byPrompt, byQuestion, topics, caseAssetRelations, caseAssetRelationByKey, caseQuestionRelations, reviewCases, reviewAssets, reviewAssetsById, reviewQuestions, coverage, sources, unresolved, unresolvedPending, caseFlags };
}
const manifestCase = id => indexes?.byCase.get(id);
const asset = id => indexes?.byAsset.get(id);
const prompt = id => indexes?.byPrompt.get(id);
const caseQuestion = id => indexes?.byQuestion.get(id);
const caseAssets = id => indexes?.caseAssetRelations.get(id) ?? [];
const caseQuestions = id => indexes?.caseQuestionRelations.get(id) ?? [];
const reviewCase = id => indexes?.reviewCases.get(id);
const fileStore = () => bundle?.files;

function clearErrors() { $('errors').innerHTML = ''; }
function showErrors(title, errors) { const list = Array.isArray(errors) ? errors : [errors]; $('errors').innerHTML = `<div class="error-card"><strong>${esc(title)}</strong><ul>${list.map(item => `<li>${esc(item)}</li>`).join('')}</ul></div>`; $('errors').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
function statusText(value) { $('persist').textContent = value; }
function errorText(error) { return error instanceof ReviewBundleError ? error.issues.join('\n') : String(error?.message ?? error); }
function download(bytes, name, type = 'application/zip') { const url = URL.createObjectURL(new Blob([bytes], { type })); const link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
function fitTextarea(element) { if (!element) return; element.style.height = 'auto'; element.style.height = `${Math.max(element.scrollHeight, 64)}px`; }
function confirmWarningOverride(label, warnings) {
  const items = blocking(warnings);
  if (!items.length) return true;
  const summary = items.map(item => `• ${item.message}`).join('\n');
  return window.confirm(`Approve ${label} despite ${items.length} blocking warning${items.length === 1 ? '' : 's'}?\n\n${summary}\n\nThe warning will remain visible. This approval records your explicit reconciliation of this record only.`);
}
function invalidateApproved(review) {
  if (review?.reviewStatus !== 'approved') return false;
  review.reviewStatus = 'needs_review';
  return true;
}
function invalidateCaseAssetReview(caseId, assetId) {
  return invalidateApproved(indexes.reviewAssets.get(caseId)?.get(assetId));
}
function invalidateAssetReviews(assetId) {
  let invalidated = false;
  const linkedCaseIds = new Set(bundle.manifest.caseAssets.filter(relation => relation.assetId === assetId).map(relation => relation.caseId));
  for (const caseId of linkedCaseIds) invalidated = invalidateCaseAssetReview(caseId, assetId) || invalidated;
  return invalidated;
}
function invalidatePromptReviews(promptId) {
  let invalidated = false;
  for (const relation of bundle.manifest.caseQuestions) {
    if (relation.questionPromptId !== promptId) continue;
    invalidated = invalidateApproved(indexes.reviewQuestions.get(relation.caseId)?.get(relation.id)) || invalidated;
  }
  return invalidated;
}
function linkedAssetReviews(assetId) {
  const result = [];
  const seen = new Set();
  for (const relation of bundle.manifest.caseAssets) {
    if (relation.assetId !== assetId || seen.has(relation.caseId)) continue;
    seen.add(relation.caseId);
    const review = indexes.reviewAssets.get(relation.caseId)?.get(assetId);
    if (review) result.push(review);
  }
  return result;
}

async function prepareLearnerImageReplacement(bytes, mimeType) {
  const data = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes);
  if (!data.byteLength || data.byteLength > PRODUCTION_LIMITS.maxImageBytes) throw new ReviewBundleError(`Replacement image must be 1-${PRODUCTION_LIMITS.maxImageBytes} bytes.`);
  if (!['image/jpeg', 'image/png'].includes(mimeType)) throw new ReviewBundleError('Replacement must be JPEG or PNG.');
  if (detectImageType(data) !== mimeType) throw new ReviewBundleError('Replacement image bytes do not match the selected MIME type.');
  const digest = await sha256Hex(data);
  return { bytes: data, mimeType, digest };
}

function commitLearnerImageReplacement(assetId, prepared, { filename = null, extractionMethod = 'human_replacement', reviews = linkedAssetReviews(assetId), preserveAssetMetadata = false } = {}) {
  const item = asset(assetId);
  if (!item) throw new ReviewBundleError(`Asset ${assetId} is missing from the manifest.`);
  if (!reviews.length) throw new ReviewBundleError(`Asset ${assetId} has no review metadata.`);
  fileStore().set(item.path, prepared.bytes);
  releaseUrl(item.path);
  if (!preserveAssetMetadata) {
    item.mimeType = prepared.mimeType;
    if (filename) item.originalFilename = filename;
  }
  for (const review of reviews) {
    review.sha256 = prepared.digest;
    review.extractionMethod = extractionMethod;
    if (review.reviewStatus !== 'rejected') review.reviewStatus = 'needs_review';
  }
  refreshQueue();
}

function releaseUrl(path) { const item = urlCache.get(path); if (item) { URL.revokeObjectURL(item.url); urlCache.delete(path); } }
function releaseResources() { for (const path of [...urlCache.keys()]) releaseUrl(path); fileStore()?.clear?.(); selectedSourcePath = null; cropSourceSelections.clear(); }
function trimUrls(protectedPaths = new Set()) { const srcs = [...document.querySelectorAll('img[src]')].map(image => image.src); for (const [path, entry] of urlCache) if (srcs.includes(entry.url)) protectedPaths.add(path); trimResourceUrlCache(urlCache, protectedPaths, undefined, path => releaseUrl(path)); }
async function resourceUrl(path, mime, generation, protectedPaths) {
  if (!fileStore()?.has(path)) return null;
  const existing = urlCache.get(path); if (existing) { existing.used = Date.now(); protectedPaths.add(path); return existing.url; }
  const bytes = await fileStore().getFile(path); if (!bytes || generation !== loadGeneration || !bundle) return null;
  const url = URL.createObjectURL(new Blob([bytes], { type: mime || detectImageType(bytes) || 'application/octet-stream' })); urlCache.set(path, { url, bytes: bytes.byteLength, used: Date.now() }); protectedPaths.add(path); trimUrls(protectedPaths); return url;
}
async function loadResources(paths, generation) {
  const resources = new Map(), queue = [...paths], protectedPaths = new Set(paths); let cursor = 0;
  const worker = async () => { while (cursor < queue.length && generation === loadGeneration) { const path = queue[cursor++], item = indexes.byPath.get(path); const url = await resourceUrl(path, item?.mimeType, generation, protectedPaths); if (url) resources.set(path, url); } };
  const workers = Array.from({ length: Math.min(3, queue.length) }, () => worker());
  await Promise.all(workers); return resources;
}

async function openDb() { return await new Promise((resolve, reject) => { const request = indexedDB.open('flashcards-slide-review', 1); request.onupgradeneeded = () => request.result.createObjectStore('bundles', { keyPath: 'bundleId' }); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); }
async function getSaved(bundleId) { try { const db = await openDb(); const request = db.transaction('bundles').objectStore('bundles').get(bundleId); const saved = await new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); db.close(); return saved; } catch { return null; } }
function snapshot() { return { bundleId: bundle.reviewMap.bundleId, sourceFingerprint: bundleFingerprint, revision: editRevision, manifest: structuredClone(bundle.manifest), reviewMap: structuredClone(bundle.reviewMap), mediaOverrides: [...(fileStore().overrides ?? [])].map(([path, bytes]) => [path, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)]), updatedAt: Date.now() }; }
async function writeSnapshot(value) { const db = await openDb(); const tx = db.transaction('bundles', 'readwrite'), store = tx.objectStore('bundles'); const existingRequest = store.get(value.bundleId); existingRequest.onsuccess = () => { if (!existingRequest.result || (existingRequest.result.updatedAt ?? 0) <= value.updatedAt) store.put(value); }; await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); }); db.close(); }
function resolveSaveWaiters(upTo, result) { const remaining = []; for (const waiter of pendingSaveResolvers) { if (waiter.target <= upTo) waiter.resolve(result); else remaining.push(waiter); } pendingSaveResolvers = remaining; }
function rejectSaveWaiters(upTo, error) { const remaining = []; for (const waiter of pendingSaveResolvers) { if (waiter.target <= upTo) waiter.reject(error); else remaining.push(waiter); } pendingSaveResolvers = remaining; }
function persist() {
  dirty = true; editRevision += 1;
  if (!bundleFingerprint) { dirtyBeforeFingerprint = true; statusText('Checking saved review…'); return Promise.resolve(false); }
  saveVersion += 1; saveGeneration = loadGeneration; clearTimeout(saveTimer);
  const target = editRevision, promise = new Promise((resolve, reject) => pendingSaveResolvers.push({ target, resolve, reject })); saveTimer = setTimeout(flushSave, 120); statusText('Saving…'); return promise;
}
async function flushSave() { return autosave.flush(); }
async function flushSaveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!bundle || !bundleFingerprint || saveGeneration !== loadGeneration) { resolveSaveWaiters(editRevision, false); return false; }
  const target = editRevision, generation = loadGeneration, value = snapshot(); saveInFlight = true; saveChain = saveChain.catch(() => {}).then(() => writeSnapshot(value));
  try { await saveChain; saveInFlight = false; const current = generation === loadGeneration && target === editRevision; if (current) { lastSavedRevision = target; dirty = false; } resolveSaveWaiters(target, current); if (current) statusText(`Saved locally · ${new Date(value.updatedAt).toLocaleTimeString()}`); return current; }
  catch (error) { saveInFlight = false; rejectSaveWaiters(target, error); if (generation === loadGeneration) statusText('Local save failed'); throw error; }
}
const autosave = createAutosaveCoordinator({
  hasPending: () => Boolean(bundle && bundleFingerprint && saveGeneration === loadGeneration && dirty && lastSavedRevision < editRevision),
  write: flushSaveNow,
  schedule: () => { if (!saveTimer) saveTimer = setTimeout(flushSave, 0); }
});
async function flushPendingSave() { while (saveTimer || saveInFlight || (bundleFingerprint && dirty && lastSavedRevision < editRevision)) { if (saveTimer || !saveInFlight) await flushSave(); else if (autosave.active) await autosave.active; else await saveChain; } return !dirty; }
async function restoreSaved(saved) { if (!persistedStateMatches(saved, bundle.reviewMap.bundleId, bundleFingerprint)) return false; bundle.manifest = saved.manifest; bundle.reviewMap = saved.reviewMap; for (const [path, buffer] of saved.mediaOverrides ?? []) bundle.files.set(path, new Uint8Array(buffer)); rebuildIndexes(); dirty = false; dirtyBeforeFingerprint = false; editRevision = saved.revision ?? editRevision; lastSavedRevision = editRevision; return true; }

async function fingerprintFile(input) {
  const fingerprintOnMainThread = async () => sha256Hex(new Uint8Array(await readBlobArrayBuffer(input)));
  if (typeof Worker === 'undefined' || !(input instanceof Blob)) return fingerprintOnMainThread();
  const code = `self.onmessage=async e=>{try{const b=new Uint8Array(await e.data.arrayBuffer());const d=await crypto.subtle.digest('SHA-256',b);self.postMessage([...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,'0')).join(''));}catch(x){self.postMessage({error:String(x)});}};`;
  const workerUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), worker = new Worker(workerUrl);
  return await new Promise((resolve, reject) => {
    let finished = false;
    const cleanup = () => { worker.terminate(); URL.revokeObjectURL(workerUrl); };
    const fallback = () => {
      if (finished) return;
      finished = true;
      cleanup();
      fingerprintOnMainThread().then(resolve, reject);
    };
    worker.onmessage = event => {
      if (event.data?.error) { fallback(); return; }
      if (finished) return;
      finished = true;
      cleanup();
      resolve(event.data);
    };
    worker.onerror = event => { event.preventDefault?.(); fallback(); };
    try { worker.postMessage(input); } catch { fallback(); }
  });
}

function refsHtml(refs) { if (!refs?.length) return '<span class="muted">No source reference</span>'; const bundleSourceIds = bundle?.reviewMap?.sourceFiles?.map(item => item.sourceId).filter(Boolean) ?? []; const multipleSources = new Set([...bundleSourceIds, ...refs.map(ref => ref.sourceId)]).size > 1; return refs.flatMap(ref => ref.pages.map(page => { const coverage = indexes.coverage.get(`${ref.sourceId}:${page}`), label = multipleSources ? `${ref.sourceId} p.${page}` : `p.${page}`; return coverage?.previewPath && fileStore().has(coverage.previewPath) ? `<button class="link-button source-ref" data-source-path="${esc(coverage.previewPath)}">${esc(label)}</button>` : `<span>${esc(label)}</span>`; })).join(', '); }
function warningHtml(warnings) { return warnings?.length ? `<div class="warnings">${warnings.map(item => `<div class="warn ${esc(item.severity)}"><b>${esc(item.severity)}</b> · ${esc(item.code)} — ${esc(item.message)}</div>`).join('')}</div>` : ''; }
function notesHtml(notes, label = 'Review notes') { return notes?.length ? `<details class="notes compact-notes"><summary>${esc(label)} (${notes.length})</summary>${notes.map(note => `<p>${esc(note)}</p>`).join('')}</details>` : ''; }
function statusSelect(kind, id, value) { return `<select class="status-select" data-status-kind="${kind}" data-status-id="${esc(id)}">${['pending', 'approved', 'needs_review', 'rejected'].map(item => `<option value="${item}" ${value === item ? 'selected' : ''}>${item.replace('_', ' ')}</option>`).join('')}</select>`; }
function counts() { const result = { all: bundle.reviewMap.cases.length, pending: 0, approved: 0, needs_review: 0, rejected: 0, blocking: 0, low: 0, missing: 0, image: 0, unresolved: 0 }; for (const item of bundle.reviewMap.cases) { result[item.reviewStatus] += 1; const flags = indexes.caseFlags.get(item.caseId); if (flags?.low) result.low += 1; if (flags?.blocking) result.blocking += 1; if (flags?.image) result.image += 1; if (flags?.missing) result.missing += 1; if (flags?.unresolved) result.unresolved += 1; } return result; }
function matchesFilter(item) { const flags = indexes.caseFlags.get(item.caseId); if (filter === 'all') return true; if (['pending', 'approved', 'needs_review', 'rejected'].includes(filter)) return item.reviewStatus === filter; if (filter === 'blocking') return flags?.blocking; if (filter === 'low') return flags?.low; if (filter === 'missing') return flags?.missing; if (filter === 'image') return flags?.image; if (filter === 'unresolved') return flags?.unresolved; return true; }
function refreshQueue(preferredId = visibleCases[index]?.caseId) { const next = []; for (const item of bundle.reviewMap.cases) if (matchesFilter(item)) next.push(item); visibleCases = next; const preferredIndex = visibleCases.findIndex(item => item.caseId === preferredId); index = preferredIndex >= 0 ? preferredIndex : Math.min(index, Math.max(0, visibleCases.length - 1)); }
function updateCounts() { for (const [key, value] of Object.entries(counts())) { const element = $(`count-${key}`); if (element) element.textContent = value; } }
function questionProblems(relation, review, { includeReconciledWarning = false } = {}) {
  const problems = [];
  const questionPrompt = prompt(relation.questionPromptId);
  if (!review) return [`Question ${relation.id} has no review metadata.`];
  if ((includeReconciledWarning || review.reviewStatus !== 'approved') && blocking(review.warnings).length) problems.push(...blocking(review.warnings).map(value => `Question ${relation.id}: ${value.message}`));
  if (!questionPrompt) problems.push(`Question ${relation.id} references a missing Prompt.`);
  else if (!String(questionPrompt.promptMd || '').trim()) problems.push(`Question ${relation.id} has a blank Prompt.`);
  if (!String(relation.answerMd || '').trim()) problems.push(`Question ${relation.id} has a blank answer.`);
  return problems;
}
function bulkEligibleQuestions(caseId) {
  return caseQuestions(caseId).filter(relation => {
    const review = indexes.reviewQuestions.get(caseId)?.get(relation.id);
    return review?.reviewStatus === 'pending' && questionProblems(relation, review, { includeReconciledWarning: true }).length === 0;
  });
}

function sourcePanel(meta, resources) {
  const activeSession = cropSession?.caseId === meta.caseId ? cropSession : null;
  const activeItem = activeSession && asset(activeSession.assetId);
  const activeMeta = activeSession && indexes.reviewAssets.get(meta.caseId)?.get(activeSession.assetId);
  if (activeSession && activeItem && activeMeta) {
    return `<section class="panel source-panel crop-workspace"><div class="panel-heading"><h2>Original source</h2><span class="badge pending">Crop workspace</span></div>${cropEditorHtml(activeItem, activeMeta, resources)}</section>`;
  }
  const pages = [];
  for (const ref of meta.sourceRefs) for (const page of ref.pages) {
    const coverage = indexes.coverage.get(`${ref.sourceId}:${page}`);
    if (coverage?.previewPath) pages.push({ ref, page, coverage, url: resources.get(coverage.previewPath) });
  }
  const selected = pages.find(item => item.coverage.previewPath === selectedSourcePath) ?? pages[0];
  selectedSourcePath = selected?.coverage.previewPath ?? null;
  return `<section class="panel source-panel"><div class="panel-heading"><h2>Original source</h2><button class="secondary" id="source-fullscreen" ${selected?.url ? '' : 'disabled'}>Open large</button></div><div class="source-meta"><b>Confidence:</b> ${esc(meta.confidence)}<br><b>Boundary notes:</b> ${esc(meta.caseBoundaryNotes || '—')}</div>${warningHtml(meta.warnings)}${notesHtml(meta.reviewNotes)}<div class="thumbs">${pages.map(item => item.url ? `<button class="thumb ${item.coverage.previewPath === selectedSourcePath ? 'selected' : ''} source-ref" data-source-path="${esc(item.coverage.previewPath)}"><img src="${item.url}" alt="Source page ${item.page}"><span>${esc(item.ref.sourceId)} · ${item.page}</span></button>` : `<span class="thumb missing">${esc(item.ref.sourceId)} · ${item.page}<br>preview not loaded</span>`).join('') || '<p class="muted">No linked source previews.</p>'}</div><div id="source-large">${selected?.url ? `<img class="source-large" src="${selected.url}" alt="Selected source page"><p>${esc(selected.ref.sourceId)} · page/slide ${selected.page}</p>` : ''}</div></section>`;
}
function workspaceGridStyle() { return `--review-source-track:${workspaceSplit}fr;--review-proposed-track:${1 - workspaceSplit}fr;`; }
function workspaceDividerHtml() { return '<div class="workspace-splitter" data-workspace-splitter role="separator" aria-orientation="vertical" aria-label="Resize Original source and Proposed import"></div>'; }
function applyWorkspaceSplit(grid) {
  const style = grid?.style;
  if (!style) return;
  if (typeof style.setProperty === 'function') {
    style.setProperty('--review-source-track', `${workspaceSplit}fr`);
    style.setProperty('--review-proposed-track', `${1 - workspaceSplit}fr`);
  } else {
    style['--review-source-track'] = `${workspaceSplit}fr`;
    style['--review-proposed-track'] = `${1 - workspaceSplit}fr`;
  }
}
function finishWorkspaceDrag(splitter, event) {
  const active = workspaceDrag;
  if (!active || active.splitter !== splitter || event.pointerId !== active.pointerId) return;
  workspaceDrag = null;
  try { if (splitter.hasPointerCapture?.(active.pointerId)) splitter.releasePointerCapture(active.pointerId); } catch {}
}
function clearWorkspaceDrag() {
  const active = workspaceDrag;
  workspaceDrag = null;
  if (!active) return;
  try { if (active.splitter.hasPointerCapture?.(active.pointerId)) active.splitter.releasePointerCapture(active.pointerId); } catch {}
}
function wireWorkspaceSplitter() {
  const splitter = document.querySelector?.('[data-workspace-splitter]'), grid = document.querySelector?.('[data-review-grid]');
  if (!splitter || !grid) return;
  splitter.addEventListener('pointerdown', event => {
    if (workspaceDrag || event.isPrimary === false) return;
    const gridRect = grid.getBoundingClientRect?.(), splitterRect = splitter.getBoundingClientRect?.();
    if (!gridRect?.width || !splitterRect?.width || gridRect.width - splitterRect.width <= WORKSPACE_MIN_PANE_WIDTH * 2) return;
    try { splitter.setPointerCapture?.(event.pointerId); } catch { return; }
    workspaceDrag = { splitter, grid, pointerId: event.pointerId };
    event.preventDefault();
  });
  splitter.addEventListener('pointermove', event => {
    const active = workspaceDrag;
    if (!active || active.splitter !== splitter || active.pointerId !== event.pointerId) return;
    const gridRect = grid.getBoundingClientRect?.(), splitterRect = splitter.getBoundingClientRect?.(), available = gridRect?.width - splitterRect?.width;
    if (!(available > WORKSPACE_MIN_PANE_WIDTH * 2)) return;
    const sourceWidth = Math.max(WORKSPACE_MIN_PANE_WIDTH, Math.min(available - WORKSPACE_MIN_PANE_WIDTH, event.clientX - gridRect.left - splitterRect.width / 2));
    workspaceSplit = sourceWidth / available;
    applyWorkspaceSplit(grid);
    event.preventDefault();
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) splitter.addEventListener(type, event => finishWorkspaceDrag(splitter, event));
}
function cropCandidates(assetId, caseId = visibleCases[index]?.caseId) {
  const meta = indexes?.reviewAssets.get(caseId)?.get(assetId);
  return resolveCropSourceCandidates(meta?.sourceRefs, bundle?.reviewMap.sourceCoverage, fileStore());
}
function cropSourceKey(assetId, caseId = visibleCases[index]?.caseId) { return `${caseId}\u0000${assetId}`; }
function selectedCropCandidate(assetId, caseId = visibleCases[index]?.caseId) {
  const candidates = cropCandidates(assetId, caseId);
  const selectedPath = cropSourceSelections.get(cropSourceKey(assetId, caseId));
  return candidates.length === 1 ? candidates[0] : candidates.find(item => item.previewPath === selectedPath) ?? null;
}
function updateCropActionAvailability() {
  if (!bundle || !indexes) return;
  document.querySelectorAll('.adjust-crop').forEach(button => {
    const assetId = button.dataset.asset, candidates = cropCandidates(assetId), selectedPath = cropSourceSelections.get(cropSourceKey(assetId));
    const available = candidates.length === 1 || candidates.some(item => item.previewPath === selectedPath);
    button.disabled = !available;
    button.title = available ? '' : candidates.length ? 'Select one of this Asset’s source references first.' : 'Crop unavailable: no linked source preview is available.';
  });
}
function selectCropSource(assetId, path) {
  if (!cropCandidates(assetId).some(candidate => candidate.previewPath === path)) return;
  cropSourceSelections.set(cropSourceKey(assetId), path);
  selectedSourcePath = path;
  updateCropActionAvailability();
}
function cropFrameStyle(crop) { return `left:${crop.x * 100}%;top:${crop.y * 100}%;width:${crop.width * 100}%;height:${crop.height * 100}%;`; }
function cropEditorHtml(item, meta, resources) {
  const session = cropSession?.assetId === item.id ? cropSession : null;
  const source = session && cropCandidates(item.id, session.caseId).find(candidate => candidate.previewPath === session.sourcePath);
  const sourceUrl = source && resources.get(source.previewPath);
  if (!session || !source || !sourceUrl) return '<div class="crop-unavailable danger">The linked source preview could not be loaded. Cancel and use Replace image if needed.</div>';
  const handles = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map(mode => `<span class="crop-handle crop-handle-${mode}" data-crop-mode="${mode}" aria-label="Resize crop ${mode}"></span>`).join('');
  return `<div class="crop-editor" data-crop-editor="${esc(item.id)}"><p class="small"><b>Adjust crop</b> · Cropping from ${esc(source.sourceId)} · page/slide ${source.page}</p><div class="crop-surface" data-crop-surface="${esc(item.id)}"><img class="crop-source-image" src="${esc(sourceUrl)}" alt="Source page ${source.page}"><div class="crop-frame" data-crop-mode="move" style="${cropFrameStyle(session.crop)}">${handles}</div></div><div class="row crop-actions"><button type="button" class="secondary" data-crop-reset="${esc(item.id)}">Reset</button><button type="button" class="secondary" data-crop-cancel="${esc(item.id)}">Cancel</button><button type="button" data-crop-save="${esc(item.id)}">Save crop</button></div></div>`;
}
function cropActionHtml(item, meta) {
  const candidates = cropCandidates(item.id), selectedPath = cropSourceSelections.get(cropSourceKey(item.id)), available = candidates.length === 1 || candidates.some(candidate => candidate.previewPath === selectedPath);
  const selected = candidates.find(candidate => candidate.previewPath === selectedPath);
  const sourcePicker = candidates.length > 1 ? `<label class="crop-source-picker">Crop source<select data-crop-source="${esc(item.id)}"><option value="" disabled ${selected ? '' : 'selected'}>Select an Asset source…</option>${candidates.map(candidate => `<option value="${esc(candidate.previewPath)}" ${candidate.previewPath === selectedPath ? 'selected' : ''}>${esc(candidate.sourceId)} · page/slide ${candidate.page}</option>`).join('')}</select></label>` : '';
  const explanation = candidates.length ? (available ? '' : '<span class="small muted crop-help">Select one of this Asset’s source references first.</span>') : '<span class="small muted crop-help">Crop unavailable: no linked source preview is available.</span>';
  return `${sourcePicker}<button type="button" class="secondary adjust-crop" data-asset="${esc(item.id)}" ${available ? '' : 'disabled'}>Adjust crop</button>${explanation}`;
}
function assetMetadataHtml(rel, item) { return `<details><summary>Edit learner image metadata</summary><label>Filename<input data-asset-field="originalFilename" value="${esc(item.originalFilename || '')}"></label><label>Alt text<input data-asset-field="altText" value="${esc(item.altText || '')}"></label><label>Source label<input data-asset-field="sourceLabel" value="${esc(item.sourceLabel || '')}"></label><label>Source URL<input data-asset-field="sourceUrl" value="${esc(item.sourceUrl || '')}"></label><label>Licence<input data-asset-field="licence" value="${esc(item.licence || '')}"></label><label>Caption<textarea data-rel-field="captionMd">${esc(rel.captionMd || '')}</textarea></label><label>Display order<input type="number" min="0" data-rel-field="displayOrder" value="${rel.displayOrder}"></label><button type="button" class="secondary replace-image">Replace image</button><input hidden type="file" accept="image/jpeg,image/png" data-replace></details>`; }
function assetCard(rel, meta, resources) {
  const item = asset(rel.assetId); if (!item) return `<div class="card error-card">Missing Asset ${esc(rel.assetId)}</div>`;
  const url = resources.get(item.path), selected = cropSession?.assetId === item.id && cropSession.caseId === visibleCases[index]?.caseId;
  const image = url ? `<img class="learner-image" src="${url}" alt="${esc(item.altText || '')}">` : '<div class="danger">Media is not materialized yet or is missing.</div>';
  return `<article class="card asset-card${selected ? ' selected-crop-target' : ''}" data-asset="${esc(item.id)}"${selected ? ' aria-selected="true" data-crop-target="true"' : ''}><div class="row between"><b>${esc(item.originalFilename || item.id)}</b>${meta ? statusSelect('asset', item.id, meta.reviewStatus) : '<span class="danger">Missing review metadata</span>'}</div>${image}<div class="row crop-toolbar">${cropActionHtml(item, meta)}</div><div class="small">Source: ${refsHtml(meta?.sourceRefs)} · extraction: ${esc(meta?.extractionMethod || '—')} · confidence: ${esc(meta?.confidence || '—')}<br>SHA-256: <details><summary>Show technical details</summary><code>${esc(meta?.sha256 || 'missing')}</code></details></div>${warningHtml(meta?.warnings)}${notesHtml(meta?.reviewNotes)}${assetMetadataHtml(rel, item)}</article>`;
}
function questionCard(item, meta, number) { const questionPrompt = prompt(item.questionPromptId); return `<article class="card question-card" data-question="${esc(item.id)}"><div class="row between question-heading"><div class="question-id"><b>Q${number}</b><span class="technical-id">${esc(item.id)}</span></div>${meta ? statusSelect('question', item.id, meta.reviewStatus) : '<span class="danger">Missing review metadata</span>'}</div><div class="small question-source"><span class="source-summary-item"><span class="source-summary-label">Prompt</span> ${refsHtml(meta?.promptSourceRefs)}</span><span class="source-summary-item"><span class="source-summary-label">Answer</span> ${refsHtml(meta?.answerSourceRefs)}</span><span class="source-summary-item"><span class="source-summary-label">Confidence</span> ${esc(meta?.confidence || '—')}</span></div>${warningHtml(meta?.warnings)}${notesHtml(meta?.reviewNotes)}<label>Prompt<textarea class="auto-grow" data-question-field="promptMd">${esc(questionPrompt?.promptMd || '')}</textarea></label><label class="answer ${revealAnswers ? '' : 'hidden'}">Answer<textarea class="auto-grow" data-question-field="answerMd">${esc(item.answerMd || '')}</textarea></label></article>`; }
function unresolvedCard(candidate) { return `<article class="card unresolved" data-unresolved="${esc(candidate.candidateId)}"><div class="row between"><b>${esc(candidate.candidateId)}</b><span class="badge ${esc(candidate.reviewStatus)}">${esc(candidate.reviewStatus)}</span></div><div class="small question-source"><span class="source-summary-item"><span class="source-summary-label">Prompt</span> ${refsHtml(candidate.promptSourceRefs)}</span><span class="source-summary-item"><span class="source-summary-label">Answer</span> ${refsHtml(candidate.answerSourceRefs)}</span><span class="source-summary-item"><span class="source-summary-label">Confidence</span> ${esc(candidate.confidence)}</span></div>${warningHtml(candidate.warnings)}${notesHtml(candidate.reviewNotes)}<label>Prompt<textarea class="auto-grow" data-u-prompt>${esc(candidate.proposedPrompt)}</textarea></label><label>Answer<textarea class="auto-grow" data-u-answer placeholder="Required to include"></textarea></label><div class="row"><button class="resolve-u">Create Prompt + Case Question</button><button class="secondary reject-u">Reject unresolved question</button></div></article>`; }
function proposedPanel(meta, resources) {
  const item = manifestCase(meta.caseId), unresolved = indexes.unresolvedPending.get(meta.caseId) ?? [], questions = caseQuestions(meta.caseId), eligible = bulkEligibleQuestions(meta.caseId);
  const bulkLabel = !questions.length || !eligible.length ? 'No eligible Q&A' : eligible.length === questions.length ? `Accept all ${questions.length} Q&A` : `Accept ${eligible.length} eligible Q&A`;
  return `<section id="proposed-import" class="panel"><div class="panel-heading"><h2>Proposed import</h2><span class="badge ${esc(meta.reviewStatus)}">${esc(meta.reviewStatus)}</span></div><label>Admin-only title<input data-edit="case.title" value="${esc(item.title || '')}"></label><label>Vignette<textarea data-edit="case.vignetteMd" rows="6">${esc(item.vignetteMd || '')}</textarea></label><h3>Fixed learner images</h3><div class="asset-grid">${caseAssets(meta.caseId).map(rel => assetCard(rel, indexes.reviewAssets.get(meta.caseId)?.get(rel.assetId), resources)).join('') || '<p class="muted">No learner images.</p>'}</div><div class="row between qa-toolbar"><h3>Case questions (${questions.length})</h3><div class="row"><button id="accept-qa" ${eligible.length ? '' : 'disabled'}>${esc(bulkLabel)}</button><button id="toggle-answers" class="secondary">${revealAnswers ? 'Hide answers' : 'Reveal answers'}</button></div></div>${questions.map((question, questionIndex) => questionCard(question, indexes.reviewQuestions.get(meta.caseId)?.get(question.id), questionIndex + 1)).join('') || '<p class="muted">No emitted questions.</p>'}${notesHtml(meta.reviewNotes)}${unresolved.length ? `<h3>Unresolved source questions</h3>${unresolved.map(unresolvedCard).join('')}` : ''}</section>`;
}
function queueHtml() { return `<div class="queue-heading"><b>Cases</b><span class="small">${visibleCases.length} in queue</span></div>${visibleCases.map((item, i) => { const title = manifestCase(item.caseId)?.title?.trim() || 'Untitled Case'; const flags = indexes.caseFlags.get(item.caseId); const problem = flags?.blocking ? ' · blocking' : flags?.missing ? ' · missing answer' : flags?.image ? ' · image warning' : ''; const status = item.reviewStatus.replace('_', ' '); return `<button class="queue-item ${i === index ? 'selected' : ''}" data-queue-index="${i}"><span class="queue-content"><b class="queue-title">${esc(title)}</b><small class="queue-meta">Case ${i + 1} · ${esc(item.caseId)}</small></span><span class="queue-state ${esc(item.reviewStatus)}" title="${esc(item.reviewStatus + problem)}"><span class="queue-state-label">${esc(status)}</span>${problem ? ' ·' : ''}</span></button>`; }).join('')}`; }
function updateNavigation() { $('prev').disabled = index <= 0; $('next').disabled = index >= visibleCases.length - 1 || !visibleCases.length; $('position').textContent = visibleCases.length ? `Case ${index + 1} of ${visibleCases.length}` : 'No Cases'; }
async function renderCurrent() { if (!bundle || coverageMode) return; updateCounts(); if (!visibleCases.length) { renderedCaseId = null; $('workspace').innerHTML = '<div class="empty">No Cases match this filter.</div>'; updateNavigation(); return; } const meta = visibleCases[index], generation = loadGeneration, paths = []; for (const ref of meta.sourceRefs) for (const page of ref.pages) { const coverage = indexes.coverage.get(`${ref.sourceId}:${page}`); if (coverage?.previewPath) paths.push(coverage.previewPath); } for (const rel of caseAssets(meta.caseId)) { const item = asset(rel.assetId), review = indexes.reviewAssets.get(meta.caseId)?.get(rel.assetId); if (item?.path) paths.push(item.path); for (const candidate of resolveCropSourceCandidates(review?.sourceRefs, bundle.reviewMap.sourceCoverage, fileStore())) paths.push(candidate.previewPath); } const resources = await loadResources([...new Set(paths)], generation); if (generation !== loadGeneration || !bundle || coverageMode || visibleCases[index]?.caseId !== meta.caseId) return; const caseChanged = renderedCaseId !== meta.caseId; $('workspace').innerHTML = `<div class="review-layout"><aside class="queue" id="queue">${queueHtml()}</aside><div class="review-grid" data-review-grid style="${workspaceGridStyle()}">${sourcePanel(meta, resources)}${workspaceDividerHtml()}${proposedPanel(meta, resources)}</div></div>`; if (caseChanged) { renderedCaseId = meta.caseId; $('proposed-import')?.scrollIntoView({ block: 'start', behavior: 'smooth' }); } wireCurrent(meta); prefetchAdjacent(generation); updateNavigation(); }
async function prefetchAdjacent(generation) { const candidates = [visibleCases[index - 1], visibleCases[index + 1]].filter(Boolean), paths = []; for (const meta of candidates) for (const rel of caseAssets(meta.caseId)) { const item = asset(rel.assetId); if (item?.path) paths.push(item.path); } let count = 0; for (const path of [...new Set(paths)]) { if (count++ >= 4 || generation !== loadGeneration) break; await resourceUrl(path, indexes.byPath.get(path)?.mimeType, generation, new Set()); } }
async function sourceSelect(path) { if (!path || !bundle) return; selectedSourcePath = path; const generation = loadGeneration, image = await resourceUrl(path, null, generation, new Set([path])); if (generation !== loadGeneration || !image) return; const thumb = document.querySelector(`[data-source-path="${CSS.escape(path)}"]`); if (thumb) { document.querySelectorAll('.thumb').forEach(item => item.classList.remove('selected')); thumb.classList.add('selected'); } const target = $('source-large'); if (target) target.innerHTML = `<img class="source-large" src="${image}" alt="Selected source page">`; updateCropActionAvailability(); }
async function approveEligibleQuestions(meta) {
  const eligible = bulkEligibleQuestions(meta.caseId);
  if (!eligible.length) return;
  for (const relation of eligible) indexes.reviewQuestions.get(meta.caseId).get(relation.id).reviewStatus = 'approved';
  refreshQueue(meta.caseId); await persist(); await renderCurrent();
}

class StaleCropSaveError extends Error {}

function assertCropSaveCurrent(capture, token) {
  const currentItem = asset(capture.assetId), currentReviews = linkedAssetReviews(capture.assetId), session = cropSession;
  const currentRelation = indexes?.caseAssetRelationByKey.get(`${capture.caseId}\u0000${capture.assetId}`);
  const currentCandidates = cropCandidates(capture.assetId, capture.caseId);
  if (!operationGuard.isCurrent(token) || loadGeneration !== capture.generation || bundle !== capture.bundle || visibleCases[index]?.caseId !== capture.caseId || currentItem !== capture.item || currentItem?.path !== capture.assetPath || currentItem?.mimeType !== capture.mimeType || currentRelation !== capture.relation || !currentRelation || session?.token !== capture.cropSessionToken || session?.sourcePath !== capture.sourcePath || !session || JSON.stringify(session.crop) !== JSON.stringify(capture.crop) || !currentCandidates.some(candidate => candidate.previewPath === capture.sourcePath) || currentReviews.length !== capture.reviews.length || currentReviews.some((review, i) => review !== capture.reviews[i])) throw new StaleCropSaveError('The crop save is no longer current.');
}

async function decodeCropSource(bytes, mimeType) {
  if (typeof Image === 'undefined') throw new ReviewBundleError('This browser cannot decode source images for cropping.');
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  try {
    return await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new ReviewBundleError('The linked source preview could not be decoded.'));
      image.src = url;
    });
  } finally { URL.revokeObjectURL(url); }
}

async function prepareCropReplacement(capture, token) {
  const sourceBytes = await fileStore().getFile(capture.sourcePath);
  assertCropSaveCurrent(capture, token);
  if (!sourceBytes?.byteLength) throw new ReviewBundleError('The linked source preview is empty or missing.');
  const sourceMime = detectImageType(sourceBytes);
  if (!sourceMime) throw new ReviewBundleError('The linked source preview is not a valid JPEG or PNG.');
  const image = await decodeCropSource(sourceBytes, sourceMime);
  assertCropSaveCurrent(capture, token);
  const naturalWidth = Number(image.naturalWidth || image.width), naturalHeight = Number(image.naturalHeight || image.height);
  if (!(naturalWidth > 0) || !(naturalHeight > 0)) throw new ReviewBundleError('The linked source preview has no usable dimensions.');
  const pixels = cropToPixels(capture.crop, naturalWidth, naturalHeight);
  const canvas = document.createElement('canvas');
  canvas.width = pixels.width; canvas.height = pixels.height;
  const context = canvas.getContext('2d');
  if (!context) throw new ReviewBundleError('This browser cannot rasterize the crop.');
  try { context.drawImage(image, pixels.x, pixels.y, pixels.width, pixels.height, 0, 0, pixels.width, pixels.height); } catch { throw new ReviewBundleError('The crop could not be rasterized.'); }
  assertCropSaveCurrent(capture, token);
  const blob = await new Promise((resolve, reject) => {
    try { canvas.toBlob(value => value ? resolve(value) : reject(new ReviewBundleError('The browser could not encode the crop.')), capture.mimeType, capture.mimeType === 'image/jpeg' ? 0.98 : undefined); } catch { reject(new ReviewBundleError('The browser could not encode the crop.')); }
  });
  assertCropSaveCurrent(capture, token);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assertCropSaveCurrent(capture, token);
  const prepared = await prepareLearnerImageReplacement(bytes, capture.mimeType);
  assertCropSaveCurrent(capture, token);
  return prepared;
}

async function enterCrop(assetId) {
  clearErrors();
  const meta = visibleCases[index], candidate = selectedCropCandidate(assetId, meta?.caseId);
  if (!meta || !candidate) { showErrors('Cannot adjust crop', ['Select one of this Asset’s linked source references first, or use Replace image.']); return false; }
  cropSession = { token: ++cropSessionSequence, caseId: meta.caseId, assetId, sourcePath: candidate.previewPath, crop: fullCrop() };
  await renderCurrent();
  return true;
}

async function cancelCrop(assetId) {
  if (cropSession?.assetId !== assetId) return;
  clearCropDrag();
  cropSession = null;
  clearErrors();
  await renderCurrent();
}

function resetCrop(assetId) {
  if (cropSession?.assetId !== assetId) return;
  cropSession.crop = fullCrop();
  updateCropFrame(cropSession);
}

function updateCropFrame(session) {
  if (!session) return;
  for (const editor of document.querySelectorAll('[data-crop-editor]')) if (editor.dataset.cropEditor === session.assetId) {
    const frame = editor.querySelector('.crop-frame');
    if (frame) frame.style.cssText = cropFrameStyle(session.crop);
  }
}

function pointerMode(event, surface) {
  const target = event.target?.closest?.('[data-crop-mode]');
  if (target?.dataset.cropMode) return target.dataset.cropMode;
  return event.target === surface ? 'move' : null;
}

function pointerPosition(event, surface) {
  const rect = surface.getBoundingClientRect();
  return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)), width: rect.width, height: rect.height };
}

function finishCropDrag(surface, event) {
  const active = cropDrag;
  if (!active || active.surface !== surface || event.pointerId !== active.pointerId) return;
  cropDrag = null;
  try { if (surface.hasPointerCapture?.(active.pointerId)) surface.releasePointerCapture(active.pointerId); } catch {}
}
function clearCropDrag() {
  const active = cropDrag;
  cropDrag = null;
  if (!active) return;
  try { if (active.surface.hasPointerCapture?.(active.pointerId)) active.surface.releasePointerCapture(active.pointerId); } catch {}
}

function wireCropEditor(assetId) {
  const editor = [...document.querySelectorAll('[data-crop-editor]')].find(item => item.dataset.cropEditor === assetId), surface = editor?.querySelector('[data-crop-surface]');
  if (!surface) return;
  surface.addEventListener('pointerdown', event => {
    if (cropDrag || event.isPrimary === false || !cropSession || cropSession.assetId !== assetId || typeof surface.setPointerCapture !== 'function') return;
    const mode = pointerMode(event, surface), position = mode && pointerPosition(event, surface);
    if (!mode || !position?.width || !position?.height) return;
    try { surface.setPointerCapture(event.pointerId); } catch { return; }
    cropDrag = { surface, pointerId: event.pointerId, mode, start: position, startCrop: { ...cropSession.crop }, sessionToken: cropSession.token };
    event.preventDefault();
  });
  surface.addEventListener('pointermove', event => {
    const active = cropDrag;
    if (!active || active.surface !== surface || active.pointerId !== event.pointerId || !cropSession || cropSession.token !== active.sessionToken) return;
    const position = pointerPosition(event, surface), deltaX = position.x - active.start.x, deltaY = position.y - active.start.y, minSize = minimumCropSize(active.start.width, active.start.height);
    cropSession.crop = active.mode === 'move' ? moveCrop(active.startCrop, deltaX, deltaY) : resizeCrop(active.startCrop, deltaX, deltaY, active.mode, minSize);
    updateCropFrame(cropSession);
    event.preventDefault();
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) surface.addEventListener(type, event => finishCropDrag(surface, event));
}

async function saveCrop(assetId) {
  clearErrors();
  if (!cropSession || cropSession.assetId !== assetId) return false;
  const token = operationGuard.begin('crop-save', 'Saving crop…');
  if (!token) return false;
  clearCropDrag();
  const session = cropSession, meta = visibleCases[index], item = asset(assetId), reviews = linkedAssetReviews(assetId), candidate = cropCandidates(assetId, meta?.caseId).find(value => value.previewPath === session.sourcePath), relation = indexes?.caseAssetRelationByKey.get(`${meta?.caseId}\u0000${assetId}`);
  const capture = { token, generation: loadGeneration, bundle, caseId: meta?.caseId, assetId, item, relation, assetPath: item?.path, mimeType: item?.mimeType, sourcePath: session.sourcePath, cropSessionToken: session.token, crop: { ...session.crop }, reviews };
  let committed = false, persistenceFailed = false;
  try {
    if (!meta || !item || !candidate || candidate.previewPath !== session.sourcePath || !reviews.length) throw new ReviewBundleError('The crop session is no longer valid.');
    statusText('Saving crop…');
    const prepared = await prepareCropReplacement(capture, token);
    assertCropSaveCurrent(capture, token);
    commitLearnerImageReplacement(assetId, prepared, { extractionMethod: 'human_crop', reviews, preserveAssetMetadata: true });
    committed = true;
    cropSession = null;
    try { await persist(); } catch (error) { persistenceFailed = true; throw error; }
    if (!operationGuard.isCurrent(token)) return false;
    await renderCurrent();
    return true;
  } catch (error) {
    if (committed && operationGuard.isCurrent(token)) { try { await renderCurrent(); } catch {} }
    if (!(error instanceof StaleCropSaveError)) showErrors('Crop save failed', [errorText(error)]);
    return false;
  } finally {
    const ownsToken = operationGuard.active === token, current = operationGuard.isCurrent(token);
    if (ownsToken) operationGuard.finish(token);
    if (ownsToken && current && !committed && !persistenceFailed) statusText('Ready');
  }
}

function wireCurrent(meta) {
  clearWorkspaceDrag();
  wireWorkspaceSplitter();
  $('toggle-answers')?.addEventListener('click', () => { revealAnswers = !revealAnswers; renderCurrent(); });
  $('accept-qa')?.addEventListener('click', () => approveEligibleQuestions(meta));
  document.querySelectorAll('.source-ref').forEach(element => element.addEventListener('click', event => { event.preventDefault(); sourceSelect(element.dataset.sourcePath); }));
  document.querySelectorAll('[data-crop-source]').forEach(element => element.addEventListener('change', () => selectCropSource(element.dataset.cropSource, element.value)));
  $('source-fullscreen')?.addEventListener('click', () => $('source-large img')?.requestFullscreen?.());
  document.querySelectorAll('[data-queue-index]').forEach(element => element.addEventListener('click', () => { cropSession = null; index = Number(element.dataset.queueIndex); selectedSourcePath = null; renderCurrent(); }));
  document.querySelectorAll('.adjust-crop').forEach(element => element.addEventListener('click', () => enterCrop(element.dataset.asset)));
  document.querySelectorAll('[data-crop-reset]').forEach(element => element.addEventListener('click', () => resetCrop(element.dataset.cropReset)));
  document.querySelectorAll('[data-crop-cancel]').forEach(element => element.addEventListener('click', () => cancelCrop(element.dataset.cropCancel)));
  document.querySelectorAll('[data-crop-save]').forEach(element => element.addEventListener('click', () => saveCrop(element.dataset.cropSave)));
  document.querySelectorAll('[data-crop-editor]').forEach(element => wireCropEditor(element.dataset.cropEditor));
  document.querySelectorAll('[data-edit]').forEach(element => element.addEventListener('change', async () => {
    const item = manifestCase(meta.caseId), isTitle = element.dataset.edit === 'case.title', nextValue = isTitle ? element.value : element.value || null, previousValue = isTitle ? item.title : item.vignetteMd;
    if (previousValue === nextValue) return;
    if (isTitle) item.title = nextValue; else item.vignetteMd = nextValue;
    const invalidated = invalidateApproved(meta);
    if (invalidated) refreshQueue(meta.caseId);
    await persist();
    if (invalidated) await renderCurrent();
  }));
  document.querySelectorAll('.auto-grow').forEach(element => { fitTextarea(element); element.addEventListener('input', () => fitTextarea(element)); });
  document.querySelectorAll('[data-asset]').forEach(card => {
    const id = card.dataset.asset, item = asset(id), rel = indexes.caseAssetRelationByKey.get(`${meta.caseId}\u0000${id}`), review = indexes.reviewAssets.get(meta.caseId)?.get(id);
    card.querySelectorAll('[data-asset-field]').forEach(element => element.addEventListener('change', async () => {
      const field = element.dataset.assetField, nextValue = element.value || null;
      if (item[field] === nextValue) return;
      item[field] = nextValue;
      const invalidated = invalidateAssetReviews(id);
      if (invalidated) refreshQueue(meta.caseId);
      await persist();
      if (invalidated) await renderCurrent();
    }));
    card.querySelectorAll('[data-rel-field]').forEach(element => element.addEventListener('change', async () => {
      const field = element.dataset.relField, nextValue = field === 'displayOrder' ? Number(element.value) : element.value || null;
      if (rel[field] === nextValue) return;
      rel[field] = nextValue;
      const invalidated = invalidateCaseAssetReview(meta.caseId, id);
      rebuildIndexes();
      if (invalidated) refreshQueue(meta.caseId);
      await persist();
      await renderCurrent();
    }));
    const input = card.querySelector('[data-replace]');
    card.querySelector('.replace-image')?.addEventListener('click', () => input.click());
    input?.addEventListener('change', () => replaceImage(id, input.files?.[0]));
  });
  document.querySelectorAll('[data-question]').forEach(card => {
    const item = caseQuestion(card.dataset.question), questionPrompt = prompt(item.questionPromptId), review = indexes.reviewQuestions.get(meta.caseId)?.get(item.id);
    card.querySelectorAll('[data-question-field]').forEach(element => element.addEventListener('change', async () => {
      const isPrompt = element.dataset.questionField === 'promptMd', previousValue = isPrompt ? questionPrompt.promptMd : item.answerMd;
      if (previousValue === element.value) return;
      if (isPrompt) questionPrompt.promptMd = element.value; else item.answerMd = element.value;
      const invalidated = isPrompt ? invalidatePromptReviews(item.questionPromptId) : invalidateApproved(review);
      if (invalidated) refreshQueue(meta.caseId);
      await persist();
      if (invalidated) await renderCurrent();
    }));
  });
  document.querySelectorAll('[data-status-kind]').forEach(element => element.addEventListener('change', async () => {
    const target = element.dataset.statusKind === 'asset' ? indexes.reviewAssets.get(meta.caseId)?.get(element.dataset.statusId) : indexes.reviewQuestions.get(meta.caseId)?.get(element.dataset.statusId);
    if (!target) return;
    if (element.value === 'approved' && target.reviewStatus !== 'approved' && !confirmWarningOverride(`${element.dataset.statusKind} ${element.dataset.statusId}`, target.warnings)) { element.value = target.reviewStatus; return; }
    target.reviewStatus = element.value; const caseId = meta.caseId; refreshQueue(caseId); await persist(); await renderCurrent();
  }));
  document.querySelectorAll('[data-unresolved]').forEach(card => { const candidateId = card.dataset.unresolved; card.querySelector('.resolve-u')?.addEventListener('click', async () => { try { resolveUnresolvedQuestion(bundle.manifest, bundle.reviewMap, candidateId, { promptMd: card.querySelector('[data-u-prompt]').value, answerMd: card.querySelector('[data-u-answer]').value }); rebuildIndexes(); refreshQueue(meta.caseId); await persist(); await renderCurrent(); } catch (error) { showErrors('Cannot resolve question', [errorText(error)]); } }); card.querySelector('.reject-u')?.addEventListener('click', async () => { rejectUnresolvedQuestion(bundle.reviewMap, candidateId); rebuildIndexes(); refreshQueue(meta.caseId); await persist(); await renderCurrent(); }); });
}
async function replaceImage(assetId, file) { clearErrors(); try { if (!file) return; if (!['image/jpeg', 'image/png'].includes(file.type)) throw new ReviewBundleError('Replacement must be JPEG or PNG.'); if (file.size <= 0 || file.size > PRODUCTION_LIMITS.maxImageBytes) throw new ReviewBundleError(`Replacement image must be 1-${PRODUCTION_LIMITS.maxImageBytes} bytes.`); const bytes = new Uint8Array(await file.arrayBuffer()), prepared = await prepareLearnerImageReplacement(bytes, file.type), item = asset(assetId), reviews = linkedAssetReviews(assetId); if (!item || !reviews.length) throw new ReviewBundleError(`Asset ${assetId} has no review metadata.`); commitLearnerImageReplacement(assetId, prepared, { filename: file.name, reviews }); await persist(); await renderCurrent(); } catch (error) { showErrors('Image replacement failed', [errorText(error)]); } }

async function approveCurrent() {
  if (coverageMode) return;
  clearErrors(); const meta = visibleCases[index]; if (!meta) return; const item = manifestCase(meta.caseId), issues = [];
  if (!String(item?.title || '').trim()) issues.push('Case title is blank.');
  if (!item?.primaryTopicId || !bundle.manifest.topics.some(value => value.id === item.primaryTopicId)) issues.push('Primary Topic is missing or invalid.');
  for (const rel of caseAssets(meta.caseId)) {
    const review = indexes.reviewAssets.get(meta.caseId)?.get(rel.assetId), problems = [];
    if (!review) { issues.push(`Image ${rel.assetId} has no review metadata.`); continue; }
    if (review.reviewStatus === 'rejected') continue;
    const image = asset(rel.assetId), bytes = image?.path ? await fileStore().getFile(image.path) : null;
    if (review.reviewStatus !== 'approved' && blocking(review.warnings).length) problems.push(...blocking(review.warnings).map(value => `Image ${rel.assetId}: ${value.message}`));
    if (!image) problems.push(`Image ${rel.assetId} is missing from the manifest.`);
    if (!bytes) problems.push(`Image ${rel.assetId} media is missing.`);
    if (bytes && bytes.byteLength > PRODUCTION_LIMITS.maxImageBytes) problems.push(`Image ${rel.assetId} exceeds the current size limit.`);
    const detected = bytes ? detectImageType(bytes) : null;
    if (bytes && !detected) problems.push(`Image ${rel.assetId} is not a valid JPEG/PNG.`);
    if (detected && image?.mimeType !== detected) problems.push(`Image ${rel.assetId} MIME does not match its bytes.`);
    if (image && !String(image.altText || '').trim()) problems.push(`Image ${rel.assetId} has blank alt text.`);
    if (bytes && (!review.sha256 || (await sha256Hex(bytes)).toLowerCase() !== review.sha256.toLowerCase())) problems.push(`Image ${rel.assetId} SHA-256 does not match its reviewed bytes.`);
    if (!problems.length) review.reviewStatus = 'approved'; else { review.reviewStatus = 'needs_review'; issues.push(...problems); }
  }
  for (const relation of caseQuestions(meta.caseId)) {
    const review = indexes.reviewQuestions.get(meta.caseId)?.get(relation.id);
    if (!review) { issues.push(`Question ${relation.id} has no review metadata.`); continue; }
    if (review.reviewStatus === 'rejected') continue;
    const problems = questionProblems(relation, review);
    if (!problems.length) review.reviewStatus = 'approved'; else { review.reviewStatus = 'needs_review'; issues.push(...problems); }
  }
  for (const candidate of (indexes.unresolved.get(meta.caseId) ?? []).filter(value => !value.resolvedCaseQuestionId && value.reviewStatus !== 'rejected')) issues.push(`Unresolved question ${candidate.candidateId} is not resolved/rejected.`);
  if (issues.length) { meta.reviewStatus = 'needs_review'; refreshQueue(meta.caseId); await persist(); showErrors('Cannot approve Case', issues); await renderCurrent(); return; }
  if (meta.reviewStatus !== 'approved' && !confirmWarningOverride(`Case ${meta.caseId}`, meta.warnings)) { meta.reviewStatus = 'needs_review'; refreshQueue(meta.caseId); await persist(); showErrors('Case approval not overridden', blocking(meta.warnings).map(value => value.message)); await renderCurrent(); return; }
  meta.reviewStatus = 'approved'; refreshQueue(meta.caseId); await persist(); await renderCurrent();
}
async function setCaseStatus(status) { if (coverageMode) return; const meta = visibleCases[index]; if (!meta) return; const caseId = meta.caseId; meta.reviewStatus = status; refreshQueue(caseId); await persist(); await renderCurrent(); }


function orderedCoverage() {
  const perSource = new Map();
  for (const page of bundle.reviewMap.sourceCoverage) {
    if (!perSource.has(page.sourceId)) perSource.set(page.sourceId, []);
    perSource.get(page.sourceId).push(page);
  }
  return bundle.reviewMap.sourceFiles.flatMap(source =>
    (perSource.get(source.sourceId) ?? []).sort((a, b) => a.page - b.page));
}
function syncCoverageToolbar() {
  for (const id of ['prev', 'next', 'approve', 'needs', 'reject', 'filter'])
    $(id).disabled = coverageMode || Boolean(operationGuard.active);
}
function stopGallery() {
  galleryToken++;
  galleryObserver?.disconnect();
  galleryObserver = null;
}
function leaveCoverage() {
  closeViewer();
  stopGallery();
  coverageMode = false;
  syncCoverageToolbar();
  renderCurrent();
}
function coverageCard(page, i) {
  const source = indexes.sources.get(page.sourceId);
  const name = source?.filename || page.sourceId;
  const available = page.previewPath && fileStore().has(page.previewPath);
  return `<button type="button" class="coverage-slide" data-gallery-index="${i}" ${available ? '' : 'disabled'} aria-label="${esc(name)} slide ${page.page}">
    <span class="coverage-slide-image">${available ? `<img alt="Source slide ${page.page} of ${esc(name)}" loading="lazy">` : '<span class="muted">Preview unavailable</span>'}</span>
    <span class="coverage-slide-caption"><b>${esc(name)} · Slide ${page.page}</b><span>${esc(page.classification || 'Unclassified')}${page.caseIds.length ? ' · ' + esc(page.caseIds.join(', ')) : ''}</span></span>
  </button>`;
}
function renderCoverage() {
  if (!bundle || !coverageMode) return;
  stopGallery();
  updateCounts();
  const pages = orderedCoverage();
  const rows = pages.map(item => {
    const source = indexes.sources.get(item.sourceId);
    const broken = item.caseIds.some(id => !manifestCase(id));
    const issue = item.classification === 'uncertain' || !item.classification || (item.previewPath && !fileStore().has(item.previewPath)) || broken;
    return `<tr class="${issue ? 'issue' : ''}"><td>${esc(source?.filename || item.sourceId)}</td><td>${item.page}</td><td>${esc(item.classification || 'missing')}</td><td>${esc(item.caseIds.join(', ') || '—')}</td><td>${esc(item.notes || '')}</td><td>${item.previewPath ? (fileStore().has(item.previewPath) ? 'available on demand' : 'missing') : 'none'}</td></tr>`;
  }).join('');
  $('workspace').innerHTML = `<section class="coverage">
    <div class="row between"><h2>Source coverage</h2><button type="button" id="back-cases">Back to Case review</button></div>
    <div class="row coverage-view-switch" role="group" aria-label="Source coverage view"><button type="button" class="secondary" id="coverage-list" aria-pressed="${coverageView === 'list'}">List</button><button type="button" class="secondary" id="coverage-gallery" aria-pressed="${coverageView === 'gallery'}">Gallery</button></div>
    ${coverageView === 'list' ? `<p class="small">Coverage is indexed without loading preview bytes.</p><table><thead><tr><th>Source</th><th>Page</th><th>Classification</th><th>Cases</th><th>Notes</th><th>Preview</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="small">${pages.length} original slides/pages · Click a slide to enlarge</p><div class="coverage-gallery-grid" id="coverage-gallery-grid">${pages.map(coverageCard).join('')}</div>`}
  </section>`;
  $('back-cases').onclick = leaveCoverage;
  $('coverage-list').onclick = () => { if (coverageView === 'list') return; galleryScroll = $('coverage-gallery-grid')?.scrollTop ?? galleryScroll; coverageView = 'list'; renderCoverage(); };
  $('coverage-gallery').onclick = () => { if (coverageView === 'gallery') return; coverageView = 'gallery'; renderCoverage(); };
  syncCoverageToolbar();
  if (coverageView === 'gallery') {
    const grid = $('coverage-gallery-grid');
    grid.scrollTop = galleryScroll;
    grid.addEventListener('scroll', () => { galleryScroll = grid.scrollTop; });
    grid.querySelectorAll('.coverage-slide').forEach(button => button.addEventListener('click', () => openViewer(Number(button.dataset.galleryIndex), button)));
    loadGallery();
  }
}
function loadGallery() {
  const grid = $('coverage-gallery-grid'), token = galleryToken;
  if (!grid) return;
  const pages = orderedCoverage();
  const slides = [...grid.querySelectorAll('.coverage-slide:not(:disabled)')];
  const visible = new Set();
  const load = async card => {
    const image = card.querySelector('img'), page = pages[Number(card.dataset.galleryIndex)];
    if (!visible.has(card) || !image || !page?.previewPath || image.getAttribute('src') || image.dataset.loading) return;
    image.dataset.loading = 'true';
    try {
      const url = await resourceUrl(page.previewPath, null, loadGeneration, new Set([page.previewPath]));
      if (!visible.has(card) || token !== galleryToken || !coverageMode || coverageView !== 'gallery' || !card.isConnected || !url) return;
      image.src = url;
    } finally { delete image.dataset.loading; }
  };
  if (typeof IntersectionObserver === 'undefined') {
    const loadVisible = () => {
      for (const card of slides) {
        const onscreen = card.offsetTop < grid.scrollTop + grid.clientHeight + 100 && card.offsetTop + card.offsetHeight >= grid.scrollTop - 100;
        if (onscreen) { visible.add(card); load(card); }
        else { visible.delete(card); card.querySelector('img')?.removeAttribute('src'); }
      }
      trimUrls();
    };
    grid.addEventListener('scroll', loadVisible);
    loadVisible();
    return;
  }
  galleryObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const image = entry.target.querySelector('img');
      if (entry.isIntersecting) { visible.add(entry.target); load(entry.target); }
      else {
        visible.delete(entry.target);
        if (image?.getAttribute('src')) image.removeAttribute('src');
        trimUrls();
      }
    }
  }, { root: grid, rootMargin: '80px' });
  slides.forEach(card => galleryObserver.observe(card));
}
function closeViewer() {
  if (viewerIndex < 0) return;
  viewerToken++;
  viewerIndex = -1;
  $('coverage-viewer')?.remove();
  const target = viewerReturnFocus?.isConnected ? viewerReturnFocus : $('coverage-gallery');
  target?.focus?.();
  viewerReturnFocus = null;
  trimUrls();
}
function zoomViewer() {
  const image = $('coverage-viewer-image');
  if (!image) return;
  if (viewerZoom === 'fit') {
    image.style.width = 'auto'; image.style.height = 'auto';
    image.style.maxWidth = '100%'; image.style.maxHeight = '100%';
  } else {
    image.style.width = `${Math.round(image.naturalWidth * viewerZoom)}px`;
    image.style.height = 'auto'; image.style.maxWidth = 'none'; image.style.maxHeight = 'none';
  }
  $('coverage-viewer-scale').textContent = viewerZoom === 'fit' ? 'Fit' : `${Math.round(viewerZoom * 100)}%`;
}
async function showViewerSlide(next) {
  const pages = orderedCoverage();
  if (next < 0 || next >= pages.length || viewerIndex < 0) return;
  viewerIndex = next;
  viewerZoom = 'fit';
  const token = ++viewerToken, page = pages[next], source = indexes.sources.get(page.sourceId);
  const image = $('coverage-viewer-image'), scroll = $('coverage-viewer-scroll');
  if (!image) return;
  $('coverage-viewer-position').textContent = `${source?.filename || page.sourceId} · Slide ${page.page} of ${source?.pageCount || '?'}`;
  $('coverage-viewer-prev').disabled = next === 0;
  $('coverage-viewer-next').disabled = next === pages.length - 1;
  scroll.scrollTo?.(0, 0);
  image.removeAttribute('src');
  image.alt = `Source slide ${page.page} of ${source?.filename || page.sourceId}`;
  $('coverage-viewer-unavailable').hidden = true;
  if (!page.previewPath || !fileStore().has(page.previewPath)) { $('coverage-viewer-unavailable').hidden = false; return; }
  const url = await resourceUrl(page.previewPath, null, loadGeneration, new Set([page.previewPath]));
  if (token !== viewerToken || !coverageMode || viewerIndex !== next || !url) return;
  image.src = url;
  zoomViewer();
}
function openViewer(position, trigger) {
  if (!coverageMode || coverageView !== 'gallery' || viewerIndex >= 0) return;
  viewerReturnFocus = trigger;
  viewerIndex = position;
  $('workspace').insertAdjacentHTML('beforeend', `<section id="coverage-viewer" class="coverage-viewer" role="dialog" aria-modal="true" aria-label="Source slide viewer">
    <div class="coverage-viewer-toolbar"><strong id="coverage-viewer-position"></strong><button type="button" id="coverage-viewer-close">Close ✕</button></div>
    <div id="coverage-viewer-scroll" class="coverage-viewer-scroll" tabindex="0"><img id="coverage-viewer-image" alt=""><p id="coverage-viewer-unavailable" hidden>Source preview unavailable.</p></div>
    <div class="coverage-viewer-toolbar"><button type="button" class="secondary" id="coverage-viewer-prev">← Previous</button><button type="button" class="secondary" id="coverage-viewer-fit">Fit</button><button type="button" class="secondary" id="coverage-viewer-native">100%</button><button type="button" class="secondary" id="coverage-viewer-minus">−</button><span id="coverage-viewer-scale">Fit</span><button type="button" class="secondary" id="coverage-viewer-plus">+</button><button type="button" class="secondary" id="coverage-viewer-next">Next →</button></div>
  </section>`);
  $('coverage-viewer-close').onclick = closeViewer;
  $('coverage-viewer-prev').onclick = () => showViewerSlide(viewerIndex - 1);
  $('coverage-viewer-next').onclick = () => showViewerSlide(viewerIndex + 1);
  $('coverage-viewer-fit').onclick = () => { viewerZoom = 'fit'; zoomViewer(); };
  $('coverage-viewer-native').onclick = () => { viewerZoom = 1; zoomViewer(); };
  $('coverage-viewer-plus').onclick = () => { viewerZoom = viewerZoom === 'fit' ? 1 : Math.min(4, viewerZoom * 1.25); zoomViewer(); };
  $('coverage-viewer-minus').onclick = () => { viewerZoom = viewerZoom === 'fit' ? 1 : Math.max(.5, viewerZoom / 1.25); zoomViewer(); };
  $('coverage-viewer-image').onload = zoomViewer;
  const scroll = $('coverage-viewer-scroll');
  let drag;
  scroll.addEventListener('pointerdown', event => { if (viewerZoom === 'fit' || event.button !== 0) return; drag = { x: event.clientX, y: event.clientY, left: scroll.scrollLeft, top: scroll.scrollTop }; scroll.setPointerCapture?.(event.pointerId); });
  scroll.addEventListener('pointermove', event => { if (!drag) return; scroll.scrollLeft = drag.left + drag.x - event.clientX; scroll.scrollTop = drag.top + drag.y - event.clientY; });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) scroll.addEventListener(type, () => { drag = null; });
  $('coverage-viewer-close').focus();
  showViewerSlide(position);
}
function canEnterCoverage() {
  if (operationGuard.active || cropSession) return false;
  for (const card of document.querySelectorAll('[data-unresolved]')) {
    const candidate = bundle.reviewMap.unresolvedQuestions.find(item => item.candidateId === card.dataset.unresolved);
    if ((card.querySelector('[data-u-answer]')?.value || '').trim() ||
      (candidate && card.querySelector('[data-u-prompt]')?.value !== candidate.proposedPrompt)) return false;
  }
  return true;
}
function enterCoverage() {
  if (!bundle || coverageMode) return;
  if (!canEnterCoverage()) { showErrors('Finish the current edit', ['Finish or cancel the active crop or unresolved-question draft before opening Source Coverage.']); return; }
  // Native blur runs current field's change handler, retaining its normal approval invalidation.
  document.activeElement?.blur?.();
  coverageMode = true;
  coverageView = 'list';
  galleryScroll = 0;
  syncCoverageToolbar();
  renderCoverage();
}


async function loadFile(input) {
  clearErrors();
  if (!input) return;
  if (operationGuard.active) { statusText(operationGuard.active.label); showErrors('Review operation in progress', ['Wait for the current backup or Import ZIP to finish before opening another bundle.']); return; }
  if (bundle && dirtyBeforeFingerprint) { showErrors('Finish checking saved review before switching bundles', ['Your edits are still waiting for exact source fingerprint verification.']); return; }
  if (bundle && dirty) {
    try {
      statusText('Saving before opening next bundle…');
      if (!await flushPendingSave()) { showErrors('Cannot switch bundles', ['The latest review edits are not saved.']); return; }
    } catch (error) {
      showErrors('Cannot switch bundles', [errorText(error)]);
      return;
    }
  }

  const generation = ++loadGeneration;
  closeViewer();
  stopGallery();
  clearCropDrag();
  cropSession = null;
  operationGuard.cancel();
  releaseResources();
  bundle = null;
  indexes = null;
  bundleFingerprint = null;
  renderedCaseId = null;
  dirty = false;
  dirtyBeforeFingerprint = false;
  editRevision = 0;
  lastSavedRevision = 0;
  $('review-controls').hidden = true;
  $('review-shell').hidden = true;
  $('workspace').replaceChildren();
  $('empty-start').hidden = false;
  $('batch').textContent = '';
  $('batch-warning').innerHTML = '';
  statusText('Opening bundle…');

  try {
    const loaded = await loadReviewBundle(input);
    if (generation !== loadGeneration) return;
    bundle = loaded;
    rebuildIndexes();
    filter = $('filter').value;
    refreshQueue();
    coverageMode = false;
    coverageView = 'list';
    galleryScroll = 0;
    $('batch').textContent = loaded.reviewMap.batchName;
    $('batch-warning').innerHTML = loaded.reviewMap.batchWarnings?.length ? `<div class="error-card"><strong>Batch warnings</strong>${warningHtml(loaded.reviewMap.batchWarnings)}</div>` : '';
    statusText('Checking saved review…');

    const saved = await getSaved(loaded.reviewMap.bundleId);
    if (generation !== loadGeneration) return;
    const fingerprint = await fingerprintFile(input);
    if (generation !== loadGeneration) return;
    bundleFingerprint = fingerprint;
    const matchingSaved = saved && persistedStateMatches(saved, bundle.reviewMap.bundleId, fingerprint);
    if (matchingSaved) {
      statusText('Restoring review…');
      await restoreSaved(saved);
      refreshQueue();
    }

    const hadDirty = dirtyBeforeFingerprint;
    dirtyBeforeFingerprint = false;
    if (hadDirty && !matchingSaved) await persist();
    if (generation !== loadGeneration) return;

    // Do not expose editing or finalization controls until saves can be fingerprint-bound.
    $('workspace').innerHTML = '<div class="empty">Preparing review…</div>';
    $('empty-start').hidden = true;
    $('review-shell').hidden = false;
    await renderCurrent();
    if (generation !== loadGeneration) return;
    $('review-controls').hidden = false;
    if (!matchingSaved) statusText(saved ? 'Ready · saved review belongs to a different ZIP' : 'Ready · local save starts after your first edit');
    else statusText(`Restored locally · ${new Date(saved.updatedAt).toLocaleTimeString()}`);
  } catch (error) {
    if (generation === loadGeneration) {
      $('review-controls').hidden = true;
      $('review-shell').hidden = true;
      $('empty-start').hidden = false;
      const message = error?.name === 'NotReadableError'
        ? 'Safari could not read the selected ZIP. Make sure it is fully downloaded and stored locally, then choose it again.'
        : errorText(error);
      showErrors('Could not open review bundle', message.split('\n'));
    }
  }
}

$('zip-input').onchange = event => loadFile(event.target.files?.[0]); const drop = $('drop'); drop.ondragover = event => { event.preventDefault(); drop.classList.add('drag'); }; drop.ondragleave = () => drop.classList.remove('drag'); drop.ondrop = event => { event.preventDefault(); drop.classList.remove('drag'); loadFile(event.dataTransfer.files?.[0]); };
function moveCase(delta) { if (coverageMode) return; clearCropDrag(); cropSession = null; if (delta < 0 && index > 0) { index -= 1; selectedSourcePath = null; return renderCurrent(); } else if (delta > 0 && index < visibleCases.length - 1) { index += 1; selectedSourcePath = null; return renderCurrent(); } }
$('prev').onclick = () => moveCase(-1); $('next').onclick = () => moveCase(1); $('approve').onclick = approveCurrent; $('needs').onclick = () => setCaseStatus('needs_review'); $('reject').onclick = () => setCaseStatus('rejected'); $('filter').onchange = event => { if (coverageMode) { event.target.value = filter; return; } clearCropDrag(); cropSession = null; filter = event.target.value; refreshQueue(); renderCurrent(); }; $('coverage').onclick = enterCoverage;
async function runBundleOperation(kind, label, successLabel, action, filename) { clearErrors(); const token = operationGuard.begin(kind, label); if (!token) return; const target = bundle, batchName = target?.reviewMap.batchName; let completed = false; try { statusText(label); if (!await flushPendingSave()) throw new ReviewBundleError('The latest review edits are not saved.'); if (!operationGuard.isCurrent(token)) return; statusText(label); const output = await action(target); if (!operationGuard.isCurrent(token)) return; download(output, filename(batchName)); completed = true; } catch (error) { if (operationGuard.isCurrent(token)) showErrors(kind === 'backup' ? 'Backup failed' : 'Finalization blocked', error instanceof ReviewBundleError ? error.issues : [errorText(error)]); } finally { const current = operationGuard.isCurrent(token); operationGuard.finish(token); if (current) statusText(completed ? successLabel : 'Ready'); } }
$('export-reviewed').onclick = () => runBundleOperation('backup', 'Backing up…', 'Backup ready', target => exportReviewedBundle(target), batchName => `${batchName.replace(/[^A-Za-z0-9._-]+/g, '-')}-reviewed.zip`); $('finalize').onclick = () => runBundleOperation('finalize', 'Creating Import ZIP…', 'Import ZIP ready', target => finalizeBundle(target).then(output => output.zip), () => 'flashcards-import-v1.zip');
window.addEventListener('beforeunload', event => { if (dirty || dirtyBeforeFingerprint || saveTimer || saveInFlight || operationGuard.active) { event.preventDefault(); event.returnValue = ''; } }); document.addEventListener('keydown', event => {
  if (!bundle) return;
  if (viewerIndex >= 0) {
    if (event.key === 'Escape') { event.preventDefault(); closeViewer(); }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); showViewerSlide(viewerIndex - 1); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); showViewerSlide(viewerIndex + 1); }
    else if (event.key === 'Tab') {
      const controls = [...$('coverage-viewer').querySelectorAll('button:not(:disabled), [tabindex="0"]')];
      if (controls.length && event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls[controls.length - 1].focus(); }
      else if (controls.length && !event.shiftKey && document.activeElement === controls[controls.length - 1]) { event.preventDefault(); controls[0].focus(); }
    }
    return;
  }
  if (coverageMode || event.target?.matches?.(inputSelector)) return;
  if (operationGuard.active) return; if (event.key === 'ArrowLeft') { event.preventDefault(); $('prev').click(); } else if (event.key === 'ArrowRight') { event.preventDefault(); $('next').click(); } else if (event.key === ' ') { event.preventDefault(); revealAnswers = !revealAnswers; renderCurrent(); } else if (event.key.toLowerCase() === 'a') approveCurrent(); else if (event.key.toLowerCase() === 'r') setCaseStatus('needs_review'); else if (event.key.toLowerCase() === 'x') setCaseStatus('rejected'); });
