/**
 * How optics learns which studies exist. The core side evaluates study
 * folders (src/core/study-library.ts) and publishes them here; optics never
 * compiles user code itself.
 */

import type { StudyRecord } from './record';
import type { StudyDefinition } from './runtime';

export interface StudyEntry {
    id: string;
    /** The definition's title, or the id when the study failed to evaluate. */
    title: string;
    definition: StudyDefinition | null;
    /** Compile, evaluation or shape error, readable as is. */
    error: string | null;
    /** Each source file with its content hash, for result records. */
    files: Array<{ name: string; hash: string }>;
    /** The committed reference run (`result.json`), and why it could not be read. */
    record: StudyRecord | null;
    recordError: string | null;
}

export interface StudyCatalog {
    /** Calls `listener` now and whenever the set of studies or any source changes. */
    subscribe(listener: (entries: StudyEntry[]) => void): () => void;
}
