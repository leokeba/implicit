/**
 * Gives one geometry module's global symbols a per-body prefix, so several
 * modules (the followed scene, study GLSL, two copies of the same library)
 * can live in one trace shader without colliding (OPTICS-PLAN.md section
 * 4.5).
 *
 * Renamed: functions, global variables and constants, structs and macros
 * declared at the top level of the source, plus the module's uniforms (which
 * the composer declares). Locals, parameters, fields and swizzles are left
 * alone, and so are comments (the scene's marker comments map compile errors
 * back to scene.glsl lines).
 */

const TOKEN = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|[A-Za-z_]\w*|\d+\.?\d*(?:[eE][+-]?\d+)?[uUfF]?|\.\d+(?:[eE][+-]?\d+)?[fF]?|\s+|./g;

/** Words that can precede a declared name without being one. */
const RESERVED = new Set([
    'const', 'uniform', 'in', 'out', 'inout', 'highp', 'mediump', 'lowp', 'precision', 'flat', 'smooth', 'invariant', 'centroid', 'layout',
    'void', 'bool', 'int', 'uint', 'float',
    'vec2', 'vec3', 'vec4', 'bvec2', 'bvec3', 'bvec4', 'ivec2', 'ivec3', 'ivec4', 'uvec2', 'uvec3', 'uvec4',
    'mat2', 'mat3', 'mat4', 'mat2x2', 'mat2x3', 'mat2x4', 'mat3x2', 'mat3x3', 'mat3x4', 'mat4x2', 'mat4x3', 'mat4x4',
    'sampler2D', 'sampler3D', 'samplerCube', 'struct', 'return', 'if', 'else', 'for', 'while', 'do', 'break', 'continue', 'discard',
    'true', 'false', 'main',
]);

export interface RenamedGlsl {
    source: string;
    /** The prefixed form of a name the module declares (or any uniform name). */
    rename(name: string): string;
}

export function prefixedName(prefix: string, name: string): string {
    // GLSL reserves names containing '__'.
    return name.startsWith('_') ? `${prefix}${name}` : `${prefix}_${name}`;
}

export function prefixGlslSymbols(source: string, prefix: string, uniformNames: string[]): RenamedGlsl {
    const tokens = source.match(TOKEN) ?? [];
    const declared = new Set<string>(uniformNames);
    // A comment is whitespace to the scan; keep its line breaks for directives.
    collectDeclarations(tokens.map((token) => (isComment(token) ? token.replace(/[^\n]/g, ' ') || ' ' : token)), declared);

    const rename = (name: string): string => (declared.has(name) ? prefixedName(prefix, name) : name);
    let previous = '';
    const output: string[] = [];
    for (const token of tokens) {
        if (isComment(token)) {
            output.push(token);
            continue;
        }
        const isName = /^[A-Za-z_]/.test(token);
        // A field or swizzle after '.' is not a global.
        output.push(isName && previous !== '.' && declared.has(token) ? prefixedName(prefix, token) : token);
        if (!/^\s+$/.test(token)) {
            previous = token;
        }
    }
    return { source: output.join(''), rename };
}

function isComment(token: string): boolean {
    return token.startsWith('//') || token.startsWith('/*');
}

function collectDeclarations(tokens: string[], declared: Set<string>): void {
    const code = tokens.filter((token) => !/^[ \t\r\f\v]+$/.test(token));
    let braces = 0;
    let parens = 0;
    let lineStart = true;
    for (let index = 0; index < code.length; index++) {
        const token = code[index];
        if (/^\s+$/.test(token)) {
            if (token.includes('\n')) {
                lineStart = true;
            }
            continue;
        }
        if (token === '#' && lineStart) {
            // `#define NAME` (object- or function-like).
            const directive = nextWord(code, index + 1);
            if (directive?.word === 'define') {
                const name = nextWord(code, directive.index + 1);
                if (name) {
                    declared.add(name.word);
                }
            }
            // Skip to the end of the directive line.
            while (index + 1 < code.length && !code[index + 1].includes('\n')) {
                index++;
            }
            continue;
        }
        lineStart = false;
        if (token === '{') {
            braces++;
        } else if (token === '}') {
            braces--;
        } else if (token === '(') {
            parens++;
        } else if (token === ')') {
            parens--;
        }
        if (braces !== 0 || parens !== 0 || !/^[A-Za-z_]\w*$/.test(token) || RESERVED.has(token)) {
            continue;
        }
        const before = previousCode(code, index);
        const after = nextCode(code, index);
        if (before === 'struct') {
            declared.add(token);
            continue;
        }
        // `type name (` (function), `type name =|;|,|[` (global), `, name =|;|,|[` (more declarators).
        const typeBefore = before !== null && (/^[A-Za-z_]\w*$/.test(before) && !['return', 'else'].includes(before) || before === ']');
        if ((typeBefore || before === ',') && after !== null && ['(', '=', ';', ',', '['].includes(after)) {
            if (before === ',' && after === '(') {
                continue;
            }
            declared.add(token);
        }
    }
}

function nextWord(code: string[], from: number): { word: string; index: number } | null {
    for (let index = from; index < code.length; index++) {
        if (code[index].includes('\n')) {
            return null;
        }
        if (/^\s+$/.test(code[index])) {
            continue;
        }
        return /^[A-Za-z_]\w*$/.test(code[index]) ? { word: code[index], index } : null;
    }
    return null;
}

function previousCode(code: string[], index: number): string | null {
    for (let cursor = index - 1; cursor >= 0; cursor--) {
        if (!/^\s+$/.test(code[cursor])) {
            return code[cursor];
        }
    }
    return null;
}

function nextCode(code: string[], index: number): string | null {
    for (let cursor = index + 1; cursor < code.length; cursor++) {
        if (!/^\s+$/.test(code[cursor])) {
            return code[cursor];
        }
    }
    return null;
}
