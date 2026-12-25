/**
 * Light studies as source folders (`studies/<id>/study.ts`, OPTICS-PLAN.md
 * section 4.10): the bundled ones from src/studies, laid under the
 * workspace's, evaluated with the shared folder-module host and published to
 * the light workbench as a StudyCatalog.
 */

import type { StudyCatalog, StudyEntry } from '../optics/study/catalog';
import { parseStudyRecord, STUDY_RECORD_FILE } from '../optics/study/record';
import { createStudyMaterials, type OpticalMaterialFile } from '../optics/study/printed-material';
import * as studyRuntime from '../optics/study/runtime';
import { isStudyDefinition } from '../optics/study/runtime';
import * as shapeRuntime from '../shape-runtime';
import { evaluateFolderModule, hashString, isScriptFileName } from './script-host';

export interface StudyBundle {
    id: string;
    files: Record<string, string>;
}

const STUDY_ENTRY_FILES = ['study.ts', 'study.js'];

const bundledStudyModules = import.meta.glob('../studies/*/*', {
    eager: true,
    query: '?raw',
    import: 'default',
}) as Record<string, string>;

const bundledStudies: StudyBundle[] = collectBundles(bundledStudyModules);

const bundledMaterialFiles: OpticalMaterialFile[] = Object.entries(import.meta.glob('../optical-materials/*.json', {
    eager: true,
    query: '?raw',
    import: 'default',
}) as Record<string, string>).map(([modulePath, source]) => ({ fileName: modulePath.split('/').pop() ?? '', source }));

/** Workspace studies over the bundled ones; the same id overlays file by file. */
export function mergeWithBundledStudies(workspace: StudyBundle[]): StudyBundle[] {
    const merged = new Map(bundledStudies.map((bundle) => [bundle.id, { id: bundle.id, files: { ...bundle.files } }]));
    for (const bundle of workspace) {
        const base = merged.get(bundle.id);
        merged.set(bundle.id, { id: bundle.id, files: { ...(base?.files ?? {}), ...bundle.files } });
    }
    return [...merged.values()].sort(byStudyId);
}

/** Workspace material files (optical-materials/) over the bundled ones, by file name. */
export function mergeWithBundledMaterials(workspace: OpticalMaterialFile[]): OpticalMaterialFile[] {
    const merged = new Map([...bundledMaterialFiles, ...workspace].map((file) => [file.fileName, file]));
    return [...merged.values()].sort((left, right) => left.fileName.localeCompare(right.fileName));
}

interface EvaluatedStudy {
    signature: string;
    entry: StudyEntry;
}

export class StudyLibrary implements StudyCatalog {
    private readonly listeners = new Set<(entries: StudyEntry[]) => void>();
    private entries: StudyEntry[] = [];
    private studies = new Map<string, EvaluatedStudy>();

    constructor() {
        this.sync(bundledStudies, bundledMaterialFiles);
    }

    /** Re-evaluates the studies whose sources changed, or all when a material did; returns true if the catalog changed. */
    public sync(bundles: StudyBundle[], materials: OpticalMaterialFile[]): boolean {
        const materialHash = hashFiles(Object.fromEntries(materials.map((file) => [file.fileName, file.source])));
        const next = new Map(bundles.map((bundle): [string, EvaluatedStudy] => {
            const signature = `${materialHash};${hashFiles(bundle.files)}`;
            const known = this.studies.get(bundle.id);
            return [bundle.id, known?.signature === signature ? known : { signature, entry: evaluateStudyBundle(bundle, materials) }];
        }));
        if (next.size === this.studies.size && [...next].every(([id, study]) => this.studies.get(id) === study)) {
            return false;
        }
        this.studies = next;
        this.entries = [...next.values()].map((study) => study.entry);
        for (const listener of this.listeners) {
            listener(this.entries);
        }
        return true;
    }

    public subscribe(listener: (entries: StudyEntry[]) => void): () => void {
        this.listeners.add(listener);
        listener(this.entries);
        return () => {
            this.listeners.delete(listener);
        };
    }
}

let evaluations = 0;

function hashFiles(files: Record<string, string>): string {
    return Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([name, source]) => `${name}=${hashString(source)}`).join(',');
}

function evaluateStudyBundle(bundle: StudyBundle, materialFiles: OpticalMaterialFile[]): StudyEntry {
    // The record states the hashes of the sources, so it is not one of them.
    const files = Object.entries(bundle.files)
        .filter(([name]) => isScriptFileName(name))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, source]) => ({ name, hash: hashString(source) }));
    // A measured filament counts as a source from its first use, which may
    // come as late as build(); named by its path from the study's folder.
    const materials = createStudyMaterials(materialFiles, (file) => {
        const name = `../../optical-materials/${file.fileName}`;
        if (!files.some((known) => known.name === name)) {
            files.push({ name, hash: hashString(file.source) });
        }
    });
    const recordSource = bundle.files[STUDY_RECORD_FILE];
    const { record, error: recordError } = typeof recordSource === 'string'
        ? parseStudyRecord(recordSource)
        : { record: null, error: null };
    const base = { id: bundle.id, files, record, recordError: recordError ? `studies/${bundle.id}/${recordError}` : null };
    const entryFile = STUDY_ENTRY_FILES.find((name) => typeof bundle.files[name] === 'string');
    if (!entryFile) {
        return { ...base, title: bundle.id, definition: null, error: `'studies/${bundle.id}' has no study.ts.` };
    }
    try {
        const exports = evaluateFolderModule({
            folderLabel: `studies/${bundle.id}`,
            fileName: entryFile,
            files: bundle.files,
            // A study builds shape bodies with implicit/shape; the geometry library compiles them.
            runtimes: { 'implicit/study': { ...studyRuntime, materials }, 'implicit/shape': shapeRuntime },
            // The materials belong to this evaluation.
            evaluation: String(++evaluations),
        });
        const definition = exports.default;
        if (!isStudyDefinition(definition)) {
            return { ...base, title: bundle.id, definition: null, error: `'studies/${bundle.id}/${entryFile}' must default-export defineStudy({...}).` };
        }
        return { ...base, title: definition.title, definition, error: null };
    } catch (error) {
        return { ...base, title: bundle.id, definition: null, error: error instanceof Error ? error.message : String(error) };
    }
}

function collectBundles(modules: Record<string, string>): StudyBundle[] {
    const byId = new Map<string, Record<string, string>>();
    for (const [modulePath, source] of Object.entries(modules)) {
        const segments = modulePath.split('/');
        const fileName = segments.pop() ?? '';
        const id = segments.pop() ?? '';
        if (!id || !fileName || !(isScriptFileName(fileName) || fileName === STUDY_RECORD_FILE)) {
            continue;
        }
        const files = byId.get(id) ?? {};
        files[fileName] = source;
        byId.set(id, files);
    }
    return [...byId.entries()]
        .map(([id, files]) => ({ id, files }))
        .sort(byStudyId);
}

/** Numbers in ids sort by value, so validation-v10 follows validation-v9. */
function byStudyId(left: StudyBundle, right: StudyBundle): number {
    return left.id.localeCompare(right.id, 'en', { numeric: true });
}
