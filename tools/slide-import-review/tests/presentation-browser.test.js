import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createOperationGuard } from '../src/operation-guard.js';

function makeElement(overrides = {}) {
  const listeners = new Map();
  return {
    disabled: false,
    hidden: false,
    value: 'all',
    textContent: '',
    innerHTML: '',
    dataset: {},
    style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    replaceChildren() { this.innerHTML = ''; this.textContent = ''; },
    scrollIntoView() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, listener) { listeners.set(type, listener); },
    insertAdjacentHTML(position, html) { this.innerHTML += html; },
    removeAttribute(name) { if (name === 'src') this.src = ''; },
    remove() { this.removed = true; this.isConnected = false; },
    focus() { this.focused = true; },
    isConnected: true,
    listener(type) { return listeners.get(type); },
    click() { return this.onclick?.(); },
    ...overrides
  };
}

function makeBundle({ sourceIds = ['source-1', 'source-2'] } = {}) {
  const sourceCoverage = sourceIds.flatMap((sourceId, index) => [3, 4].map(page => ({
    sourceId,
    page,
    classification: 'case',
    caseIds: ['case-1'],
    notes: null,
    previewPath: `source-previews/${sourceId}-page-${page}.jpg`
  })));
  const files = new Map(sourceCoverage.map(item => [item.previewPath, new Uint8Array([1, item.page + sourceIds.indexOf(item.sourceId)])]));
  files.overrides = new Map();
  files.getFile = async path => files.get(path);
  const answerSourceId = sourceIds[1] ?? sourceIds[0];
  const question = { id: 'question-1', caseId: 'case-1', questionPromptId: 'prompt-1', answerMd: 'Answer' };
  const questionReview = {
    caseQuestionId: question.id,
    reviewStatus: 'pending',
    confidence: 'high',
    warnings: [],
    promptSourceRefs: [{ sourceId: sourceIds[0], pages: [3] }],
    answerSourceRefs: [{ sourceId: answerSourceId, pages: [4] }],
    reviewNotes: []
  };
  return {
    files,
    manifest: {
      version: 1,
      packageId: 'presentation-browser-test',
      topics: [],
      cases: [{ id: 'case-1', title: 'Presentation Case', vignetteMd: 'Vignette', primaryTopicId: null, secondaryTopicIds: [] }],
      assets: [],
      caseAssets: [],
      questionPrompts: [{ id: 'prompt-1', promptMd: 'Prompt' }],
      caseQuestions: [question],
      topicQuestions: []
    },
    reviewMap: {
      version: 1,
      bundleId: 'presentation-browser-bundle',
      batchName: 'Presentation browser test',
      sourceFiles: sourceIds.map(sourceId => ({ sourceId, filename: `${sourceId}.pdf`, repository: null, path: null, ref: null, pageCount: 4 })),
      sourceCoverage,
      batchWarnings: [],
      unresolvedQuestions: [],
      cases: [{
        caseId: 'case-1',
        reviewStatus: 'pending',
        confidence: 'high',
        warnings: [],
        sourceRefs: [{ sourceId: sourceIds[0], pages: [3] }],
        caseBoundaryNotes: null,
        assets: [],
        questions: [questionReview],
        reviewNotes: []
      }]
    }
  };
}

function loadHarness() {
  let source = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
  source = source.replace(/import\s+\{[\s\S]*?\}\s+from\s+'\.\/[^']+';\n/g, '');
  source += `
globalThis.__presentationTest = {
  setBundle(nextBundle) {
    bundle = nextBundle;
    bundleFingerprint = 'test-fingerprint';
    loadGeneration = 1;
    saveGeneration = 1;
    rebuildIndexes();
    visibleCases = bundle.reviewMap.cases;
    index = 0;
    selectedSourcePath = null;
  },
  setRender(fn) { renderCurrent = fn; },
  setPersist(fn) { persist = fn; },
  setLoadResources(fn) { loadResources = fn; },
  enterCoverage,
  renderCurrent,
  orderedCoverage,
  openViewer,
  showViewerSlide,
  closeViewer,
  refsHtml,
  questionCard,
  wireCurrent,
  moveCase,
  loadFile,
  current() { return { bundle, index, visibleCases, selectedSourcePath }; }
};
`;
  const elements = new Map();
  const selectorResults = new Map();
  const documentListeners = new Map();
  const document = {
    listener(type) { return documentListeners.get(type); },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
    querySelector(selector) {
      if (selector.startsWith('[data-source-path=')) return selectorResults.get('.source-ref')?.[0] ?? null;
      return null;
    },
    querySelectorAll(selector) { return selectorResults.get(selector) ?? []; },
    addEventListener(type, callback) { documentListeners.set(type, callback); },
    createElement() { return makeElement(); }
  };
  const window = { addEventListener() {}, confirm: () => false };
  let objectUrl = 0;
  const URLApi = { createObjectURL() { objectUrl += 1; return `blob:presentation-${objectUrl}`; }, revokeObjectURL() {} };
  const context = {
    console,
    document,
    window,
    CSS: { escape: value => value },
    URL: URLApi,
    Blob,
    Map,
    Set,
    Date,
    Promise,
    Uint8Array,
    structuredClone,
    setTimeout,
    clearTimeout,
    ReviewBundleError: class ReviewBundleError extends Error {
      constructor(message, issues = []) { super(message); this.issues = issues.length ? issues : [message]; }
    },
    loadReviewBundle: async () => null,
    exportReviewedBundle: () => new Uint8Array(),
    finalizeBundle: async () => ({ zip: new Uint8Array() }),
    resolveUnresolvedQuestion() {},
    rejectUnresolvedQuestion() {},
    detectImageType: () => null,
    sha256Hex: async () => 'test-fingerprint',
    readBlobArrayBuffer: blob => blob.arrayBuffer(),
    PRODUCTION_LIMITS: { maxImageBytes: 10_000_000 },
    persistedStateMatches: () => false,
    createAutosaveCoordinator: () => ({ flush: async () => true, active: null }),
    trimResourceUrlCache() {},
    hasActiveMissingAnswer: () => false,
    createOperationGuard
  };
  vm.runInNewContext(source, context, { filename: 'slide-review-presentation-app.js' });
  return { context, harness: context.__presentationTest, elements, selectorResults };
}

test('multi-source provenance preserves source identity and clickable selection while single-source bundles stay compact', async () => {
  const { harness, selectorResults, elements } = loadHarness();
  const multiSourceBundle = makeBundle();
  harness.setBundle(multiSourceBundle);
  const questionReview = multiSourceBundle.reviewMap.cases[0].questions[0];
  const multiSourceHtml = harness.questionCard(multiSourceBundle.manifest.caseQuestions[0], questionReview, 1);
  assert.match(multiSourceHtml, /source-1 p\.3/);
  assert.match(multiSourceHtml, /source-2 p\.4/);
  assert.match(multiSourceHtml, /data-source-path="source-previews\/source-2-page-4\.jpg"/);

  const link = makeElement({ dataset: { sourcePath: 'source-previews/source-2-page-4.jpg' } });
  selectorResults.set('.source-ref', [link]);
  selectorResults.set('.thumb', []);
  elements.set('source-large', makeElement());
  elements.get('source-large').innerHTML = '<img src="before">';
  harness.wireCurrent(multiSourceBundle.reviewMap.cases[0]);
  let prevented = false;
  await link.listener('click')({ preventDefault() { prevented = true; } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(prevented, true);
  assert.equal(harness.current().selectedSourcePath, 'source-previews/source-2-page-4.jpg');
  assert.match(elements.get('source-large').innerHTML, /blob:presentation-1/);

  const singleSourceBundle = makeBundle({ sourceIds: ['source-1'] });
  harness.setBundle(singleSourceBundle);
  const compactHtml = harness.questionCard(singleSourceBundle.manifest.caseQuestions[0], singleSourceBundle.reviewMap.cases[0].questions[0], 1);
  assert.match(compactHtml, />p\.3<\/button>/);
  assert.match(compactHtml, />p\.4<\/button>/);
  assert.doesNotMatch(compactHtml, /source-1 p\./);
});

test('styled file input keeps the real onchange load path executable', async () => {
  const { context, harness, elements } = loadHarness();
  harness.setRender(async () => {});
  const opened = { name: 'bundle-review.zip', arrayBuffer: async () => new ArrayBuffer(0) };
  let received = null;
  let resolveFingerprint;
  let fingerprintStarted;
  const started = new Promise(resolve => { fingerprintStarted = resolve; });
  context.sha256Hex = async () => {
    fingerprintStarted();
    return await new Promise(resolve => { resolveFingerprint = resolve; });
  };
  context.loadReviewBundle = async input => { received = input; return makeBundle({ sourceIds: ['source-1'] }); };
  const loading = elements.get('zip-input').onchange({ target: { files: [opened] } });
  await started;
  assert.equal(elements.get('review-controls').hidden, true);
  assert.equal(elements.get('review-shell').hidden, true);
  resolveFingerprint('test-fingerprint');
  await loading;
  assert.equal(received, opened);
  assert.equal(elements.get('empty-start').hidden, true);
  assert.equal(elements.get('review-controls').hidden, false);
  assert.equal(elements.get('review-shell').hidden, false);
  assert.equal(elements.get('batch').textContent, 'Presentation browser test');
});

test('changing Cases scrolls Proposed import below the pinned header without scrolling same-Case edits', async () => {
  const { harness, elements } = loadHarness();
  const bundle = makeBundle();
  bundle.manifest.cases.push({ ...bundle.manifest.cases[0], id: 'case-2', title: 'Second Case' });
  bundle.manifest.questionPrompts.push({ id: 'prompt-2', promptMd: 'Second prompt' });
  bundle.manifest.caseQuestions.push({ ...bundle.manifest.caseQuestions[0], id: 'question-2', caseId: 'case-2', questionPromptId: 'prompt-2' });
  const secondReview = structuredClone(bundle.reviewMap.cases[0]);
  secondReview.caseId = 'case-2';
  secondReview.questions = secondReview.questions.map(question => ({ ...question, caseQuestionId: 'question-2' }));
  bundle.reviewMap.cases.push(secondReview);
  harness.setBundle(bundle);
  harness.setLoadResources(async () => new Map());

  const scrollCalls = [];
  elements.set('proposed-import', makeElement({ scrollIntoView: options => scrollCalls.push(options) }));
  await harness.renderCurrent();
  await harness.renderCurrent();
  assert.equal(scrollCalls.length, 1, 'rerendering the current Case must keep the current scroll position');

  await harness.moveCase(1);
  assert.equal(scrollCalls.length, 2);
  assert.equal(scrollCalls[1].block, 'start');
  assert.equal(scrollCalls[1].behavior, 'smooth');
});

test('gallery follows sourceFiles and page order despite shuffled multi-source coverage; read-only navigation preserves approval', async () => {
  const { harness, elements } = loadHarness();
  const bundle = makeBundle();
  bundle.reviewMap.sourceFiles.reverse();
  bundle.reviewMap.sourceCoverage.reverse();
  bundle.reviewMap.cases[0].reviewStatus = 'approved';
  harness.setBundle(bundle);
  harness.setRender(async () => {});
  elements.get('coverage').click();
  assert.equal(bundle.reviewMap.cases[0].reviewStatus, 'approved');
  elements.get('coverage-gallery').click();
  const html = elements.get('workspace').innerHTML;
  const labels = ['source-2.pdf · Slide 3', 'source-2.pdf · Slide 4', 'source-1.pdf · Slide 3', 'source-1.pdf · Slide 4'];
  const offsets = labels.map(label => html.indexOf(label));
  assert.ok(offsets.every(offset => offset > 0), html);
  assert.deepEqual(offsets, [...offsets].sort((a, b) => a - b));
  assert.doesNotMatch(html, /<img[^>]* src=/, 'gallery does not eagerly load every full-resolution image');
  await elements.get('approve').click();
  await elements.get('reject').click();
  elements.get('next').click();
  const filter = elements.get('filter');
  filter.value = 'rejected';
  filter.onchange({ target: filter });
  assert.equal(filter.value, 'all');
  assert.equal(harness.current().index, 0);
  assert.equal(bundle.reviewMap.cases[0].reviewStatus, 'approved');
  assert.equal(elements.get('approve').disabled, true);
  assert.equal(elements.get('reject').disabled, true);
});

test('committing an approved Case edit while entering gallery preserves approval invalidation and late saves cannot replace gallery', async () => {
  const { harness, context, elements, selectorResults } = loadHarness();
  const bundle = makeBundle();
  const meta = bundle.reviewMap.cases[0];
  meta.reviewStatus = 'approved';
  harness.setBundle(bundle);
  let finishPersist;
  harness.setPersist(() => new Promise(resolve => { finishPersist = resolve; }));
  const input = makeElement({ dataset: { edit: 'case.title' }, value: 'Edited title' });
  selectorResults.set('[data-edit]', [input]);
  harness.wireCurrent(meta);
  context.document.activeElement = { blur() { input.listener('change')(); } };
  elements.get('coverage').click();
  assert.equal(bundle.manifest.cases[0].title, 'Edited title');
  assert.equal(meta.reviewStatus, 'needs_review', 'real content edits retain existing approval invalidation');
  elements.get('coverage-gallery').click();
  const grid = elements.get('coverage-gallery-grid');
  grid.scrollTop = 72;
  const galleryHtml = elements.get('workspace').innerHTML;
  finishPersist(true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(elements.get('workspace').innerHTML, galleryHtml, 'late edit save must not replace gallery');
  assert.equal(grid.scrollTop, 72, 'late edit save must not reset scroll position');
  assert.equal(meta.reviewStatus, 'needs_review');
});

test('viewer receives and restores focus; slide arrows cannot mutate the underlying Case', async () => {
  const { harness, context, elements } = loadHarness();
  const bundle = makeBundle();
  bundle.reviewMap.cases[0].reviewStatus = 'approved';
  harness.setBundle(bundle);
  harness.setRender(async () => {});
  const trigger = makeElement({ focus() { context.document.activeElement = this; } });
  const close = makeElement({ focus() { context.document.activeElement = this; } });
  elements.set('coverage-viewer-close', close);
  elements.set('workspace', makeElement());
  harness.enterCoverage();
  elements.get('coverage-gallery').click();
  harness.openViewer(0, trigger);
  assert.equal(context.document.activeElement, close, 'focus moves into viewer');
  await harness.showViewerSlide(1);
  assert.match(elements.get('coverage-viewer-position').textContent, /source-1\.pdf · Slide 4 of 4/);
  context.document.listener('keydown')({ key: 'x', target: null, preventDefault() {} });
  assert.equal(bundle.reviewMap.cases[0].reviewStatus, 'approved', 'Case shortcuts are isolated');
  context.document.listener('keydown')({ key: 'Escape', target: null, preventDefault() {} });
  assert.equal(context.document.activeElement, trigger, 'focus returns to invoking thumbnail');
  assert.equal(bundle.reviewMap.cases[0].reviewStatus, 'approved');
});
