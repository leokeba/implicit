import ts from 'typescript';

export type ModuleRequire = (specifier: string) => unknown;

export interface EvaluateModuleOptions {
    source: string;
    /** Used for transpile diagnostics and error messages, e.g. 'lamp_shade/scene.ts'. */
    fileName: string;
    /** Resolves import specifiers ('implicit/scene', './helper'). Throws on unknown specifiers. */
    require?: ModuleRequire;
    /**
     * Cache key for the evaluated exports. Must cover every input that affects
     * the result, including sources reachable through `require`. Omit to
     * disable caching.
     */
    cacheKey?: string;
}

const moduleExportsCache = new Map<string, Record<string, unknown>>();

/**
 * Compiles a user-authored TS/JS module to CommonJS and evaluates it.
 * Throws with readable messages on compile or runtime failure.
 */
export function evaluateUserModule(options: EvaluateModuleOptions): Record<string, unknown> {
    const cached = options.cacheKey ? moduleExportsCache.get(options.cacheKey) : undefined;
    if (cached) {
        return cached;
    }

    const compiledSource = transpileUserModule(options.source, options.fileName);
    const moduleRef: { exports: Record<string, unknown> } = { exports: {} };
    const requireShim: ModuleRequire = options.require ?? ((specifier: string) => {
        throw new Error(`'${options.fileName}' cannot import '${specifier}': imports are not available here.`);
    });

    const factory = new Function('module', 'exports', 'require', compiledSource) as (
        module: { exports: Record<string, unknown> },
        exports: Record<string, unknown>,
        require: ModuleRequire,
    ) => void;
    factory(moduleRef, moduleRef.exports, requireShim);

    if (options.cacheKey) {
        moduleExportsCache.set(options.cacheKey, moduleRef.exports);
    }

    return moduleRef.exports;
}

export interface FolderModuleOptions {
    /** Names the folder in messages and cache keys, e.g. 'lamp_shade' or 'studies/first-light'. */
    folderLabel: string;
    /** The module to evaluate, a file name inside `files`. */
    fileName: string;
    /** Every source of the folder, keyed by file name; non-script files are ignored. */
    files: Record<string, string>;
    /** Bare specifiers the folder may import, e.g. { 'implicit/scene': runtime }. */
    runtimes: Record<string, unknown>;
    /** Tells evaluations of the same sources apart when `runtimes` differ between them. */
    evaluation?: string;
}

/**
 * Evaluates one module of a source folder (a scene, a study) with an import
 * shim for the given runtimes and folder-local './module' imports. Results
 * are cached per folder content, so unchanged folders do not re-evaluate.
 */
export function evaluateFolderModule(options: FolderModuleOptions): Record<string, unknown> {
    const combinedHash = hashString(
        Object.entries(options.files)
            .filter(([fileName]) => isScriptFileName(fileName))
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([fileName, source]) => `${fileName}\n${source}`)
            .join(' ')
    ) + (options.evaluation ? `:${options.evaluation}` : '');
    return evaluateFolderModuleAt(options, options.fileName, combinedHash, []);
}

export function isScriptFileName(fileName: string): boolean {
    return /\.(ts|js)$/i.test(fileName);
}

/** The folder file a './module' specifier names, or null. */
export function resolveFolderSpecifier(specifier: string, files: Record<string, string>): string | null {
    const base = specifier.startsWith('./') ? specifier.slice(2) : specifier;
    if (!base || base.includes('/') || base.includes('..')) {
        return null;
    }
    const candidates = [base, `${base}.ts`, `${base}.js`];
    return candidates.find((candidate) => typeof files[candidate] === 'string') ?? null;
}

function evaluateFolderModuleAt(
    options: FolderModuleOptions,
    fileName: string,
    combinedHash: string,
    importStack: string[],
): Record<string, unknown> {
    const { folderLabel, files, runtimes } = options;
    if (importStack.includes(fileName)) {
        throw new Error(`Circular import in '${folderLabel}': ${[...importStack, fileName].join(' -> ')}`);
    }
    const source = files[fileName];
    if (typeof source !== 'string') {
        throw new Error(`Module '${fileName}' was not found in '${folderLabel}'.`);
    }

    return evaluateUserModule({
        source,
        fileName: `${folderLabel}/${fileName}`,
        cacheKey: `folder-module:${folderLabel}:${fileName}:${combinedHash}`,
        require: (specifier) => {
            if (Object.prototype.hasOwnProperty.call(runtimes, specifier)) {
                return runtimes[specifier];
            }
            if (specifier.startsWith('./')) {
                const resolved = resolveFolderSpecifier(specifier, files);
                if (!resolved) {
                    throw new Error(`Cannot resolve import '${specifier}' from '${folderLabel}/${fileName}'.`);
                }
                return evaluateFolderModuleAt(options, resolved, combinedHash, [...importStack, fileName]);
            }
            const allowed = Object.keys(runtimes).map((name) => `'${name}'`).join(', ');
            throw new Error(
                `Cannot import '${specifier}' from '${folderLabel}/${fileName}': only ${allowed} and folder-local './module' imports are available.`
            );
        },
    });
}

export function transpileUserModule(source: string, fileName: string): string {
    const result = ts.transpileModule(source, {
        compilerOptions: {
            target: ts.ScriptTarget.ES2020,
            module: ts.ModuleKind.CommonJS,
            allowJs: true,
            useDefineForClassFields: false,
        },
        fileName,
        reportDiagnostics: true,
    });

    const diagnostics = result.diagnostics?.filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error) ?? [];
    if (diagnostics.length > 0) {
        const message = diagnostics
            .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
            .join('\n');
        throw new Error(`'${fileName}' failed to compile.\n${message}`);
    }

    return result.outputText;
}

export function hashString(value: string): string {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }

    return (hash >>> 0).toString(16).padStart(8, '0');
}
