# External source-bank indexing and reconciliation

_Status: proposed external editorial workflow; no application or infrastructure changes implied._

## Goal and boundaries

Maintain an inventory of teaching material and a checklist of which distinct clinical Cases and teaching questions are represented in Production. The existing reviewed extraction, local review/finalization and resumable Admin import workflow remains unchanged.

- Google Drive remains the source-material library; preserve the existing folder hierarchy and legacy Completed folders.
- Google Sheets holds the editorial indexes, not authoritative Production state.
- Production D1 is authoritative for uploaded content. A dated, read-only local content snapshot supports reconciliation.
- No application schema, importer, reviewer, Worker, deployment, automatic Drive scanning, background service or vector database is required.
- Keep all private source locations, account identifiers, access credentials, teaching content, image bytes, actual indexes and Production exports outside this public repository. Examples here are schematic only.

## Private index layout

Create one private master-index folder separate from the source bank. It contains an indexing-instructions document, a folder/file registry spreadsheet, system/category spreadsheets and a dated private Production reconciliation snapshot or reference to one. Choose categories to suit the teaching bank (e.g. ECG, spirometry, laboratory investigations, ophthalmology, ENT/audiometry, dermatology, radiology, musculoskeletal and other cases). Mixed teaching collections can contribute to multiple categories. The instructions record the private index locations and the workflow below.

### Registry

| Tab | Suggested fields |
| --- | --- |
| Folders | Stable folder ID/link, display name, last indexed date, indexing status, files accounted for, notes |
| Files | Stable file ID/link, folder reference, name, version/checksum or modified date when available, file status, case count, notes |

Folder status describes indexing, never upload completion. Use file records to detect new or changed files when a folder is revisited; folder names and modification times alone do not establish coverage. Include nested folders and associated question/answer files when relevant. A file may be indexed, pending, changed, unavailable, excluded or an identified exact duplicate; retain the reason and reference. Mark a folder indexed only after every in-scope file is accounted for; explicitly record partial coverage and unreadable files.

### Category indexes

| Tab | Suggested fields |
| --- | --- |
| Case index | Stable editorial ID, diagnosis/title, concise distinguishing vignette/stimulus features, question objectives, upload status, verified Production Case ID(s), last verification date |
| Source occurrences | Editorial ID or unresolved candidate, source file ID/link and slide/page range, associated answer source if separate, overlap status, additional question objectives, notes |

Keep one editorial record per confirmed distinct Case, with multiple source occurrences as needed. Preserve distinct presentations of the same diagnosis. Uncertain matches remain separate candidates until reviewed. Index summaries should be compact, with links to evidence rather than copying full teaching text. Use one canonical category for a cross-category Case and cross-reference it from other categories rather than duplicating its identity.

## On-demand indexing

1. The operator uploads new material into a new folder in the existing bank and explicitly requests indexing of that folder. Existing folders can also be indexed or revisited.
2. Read the registry and enumerate the requested folder recursively. Identify new and changed files; do not reread unchanged, fully indexed files by default.
3. Inspect source material, including paired answer files and images where relevant, to identify distinct clinical Cases and their question objectives. This is compact indexing, not full import-package extraction.
4. Compare with relevant category indexes and, when available, a current Production reference. Record new Cases, confirmed overlapping occurrences, potential duplicates and genuinely additional material.
5. Update category indexes, file records and finally the folder status. Report what was indexed, unresolved and excluded. No import or source-file move is implied by indexing.

Repeat only on request. No scheduled scanning is necessary. If content changes or another file is added to a previously indexed folder, re-enumerate it and handle only the affected records; preserve existing references and explicitly reconcile changed page ranges.

## Reconciliation rules

Indexing and upload status are independent. Suggested upload/coverage states: pending, verified uploaded, equivalent existing Case, additional content, uncertain match, deliberately excluded. A missing or stale snapshot means unverified, not confirmed absent.

Use stable Production Case IDs, distinguishing clinical features, learner stimuli and question objectives. A shared diagnosis or generic question prompt is insufficient to establish equivalence. Exact image fingerprints can support matching where available, but identical images can have distinct educational uses. Compare the full Case/question evidence where needed. Do not automatically merge, delete or alter Production Cases. Record an existing Case match only when sufficiently supported; flag ambiguous, conflicting and additional content for human review. Keep source references even when the source Case is redundant.

A review bundle, a Completed folder or local import approval is not proof of successful Production import. After import, reconcile against a fresh Production read-only reference before marking a Case uploaded. Record snapshot date and target environment; distinguish inactive or removed Cases and exclude Preview-only content from Production confirmation.

## Local Codex reconciliation option

Local Codex CLI can perform the bulk inventory comparison using a usable repository checkout, selected source files downloaded or synced locally, private exported index tables, and the repository's existing Production-content replica/read-only tooling. Consult `LOCAL_DEVELOPMENT_REPLICA.md` for the current refresh procedure and `LOCAL_CODEX_EXECUTION_GUIDANCE.md` for local agent execution. Do not assume a local development replica is current or pristine; verify its freshness and Production origin, and do not count local test content as Production. Alternatively produce a narrowly scoped private read-only export using the approved credential and ownership boundaries.

An optional reconciliation helper may export IDs, titles, full vignettes, Topics, contextual questions/answers and available Asset identifiers or hashes for local comparison, using current schema and existing tooling. Do not export learner/auth/session data. The existing GitHub snapshot workflow is a useful reference for read-only queries but its current log-oriented output is not a suitable place for private detailed teaching content in a public repository. Keep expanded exports and reports local or in an authorised private location, never public Actions logs/artifacts or Git commits.

Suggested division of work:
- Local deterministic scripts enumerate files and compare stable identifiers, hashes and normalized text; rank candidate matches.
- Codex inspects ambiguous candidate pairs and source evidence as needed, rather than loading the whole bank into model context.
- Produce a private CSV reconciliation report keyed by editorial/source and Production IDs, with evidence, proposed status and unresolved items. Human confirmation controls uncertain matches. Apply accepted results to the private Sheets through an authorised Drive-enabled agent or a manual import; direct Sheets writes from Codex require a separately configured connection and are not assumed.
- Keep any helper optional and standalone, with no changes to the import contract or Production mutation path. Use existing tools first; add automation only if the pilot demonstrates a real need.

## Rollout

1. Establish private registry and category templates plus indexing instructions.
2. Prepare a fresh private Production reference with the minimum fields needed for matching.
3. Pilot one small category and a source folder that includes known overlaps, historical uploads and unprocessed Cases.
4. Review match accuracy and retrieval cost; refine columns/statuses before expanding.
5. Index historical folders progressively and new folders on demand; reconcile after successful imports.

No implementation or operational execution is authorized by this concept document alone. Related living contracts: `SLIDE_TO_FLASHCARDS_REVIEWED_IMPORT_WORKFLOW.md`, `CONTENT_IMPORT_PACKAGES.md`, `LOCAL_DEVELOPMENT_REPLICA.md`.
