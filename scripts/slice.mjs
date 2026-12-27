// Slices scenes to G-code from the command line:
//
//   npm run slice -- <scene>... [--variant <name> | --all-variants] [--out <file or folder>]
//   npm run slice -- --list
//
// The slicer samples the scene on the GPU through WebGL2, so this starts the
// dev server on a free port and runs src/cli/slice-page.ts in a headless
// Chrome (CHROME_PATH, or the installed one). It reads the same files as the
// app, IMPLICIT_WORKSPACE included; there are no overrides to pass, since
// what a file is made from belongs in scene.ts. File names go to stdout, everything else to stderr.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';

const USAGE = `Usage: npm run slice -- <scene>... [--variant <name> | --all-variants] [--out <file or folder>]
       npm run slice -- --list`;
const PROGRESS_PREFIX = 'implicit-progress ';
/** Characters of G-code per DevTools message. */
const READ_CHUNK = 2_000_000;
const BROWSER_START_TIMEOUT_MS = 20_000;

const CHROME_PATHS = {
    darwin: [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ],
    linux: ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
    win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
};

class UsageError extends Error {}

function readArguments() {
    let parsed;
    try {
        parsed = parseArgs({
            allowPositionals: true,
            options: {
                variant: { type: 'string' },
                'all-variants': { type: 'boolean', default: false },
                out: { type: 'string', short: 'o' },
                list: { type: 'boolean', default: false },
                help: { type: 'boolean', short: 'h', default: false },
            },
        });
    } catch (error) {
        throw new UsageError(error.message);
    }
    const { values, positionals } = parsed;
    if (values.variant !== undefined && values['all-variants']) {
        throw new UsageError('--variant and --all-variants exclude each other.');
    }
    if (!values.list && !values.help && positionals.length === 0) {
        throw new UsageError('Name a scene to slice.');
    }
    return { ...values, scenes: positionals };
}

function findChrome() {
    const found = process.env.CHROME_PATH ?? (CHROME_PATHS[process.platform] ?? []).find((candidate) => existsSync(candidate));
    if (!found) {
        throw new Error('No Chrome found; set CHROME_PATH to a Chromium-based browser.');
    }
    return found;
}

/** Starts Chrome on its own empty profile; resolves with its DevTools socket address. */
function startChrome(profile) {
    const child = spawn(findChrome(), [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--ignore-gpu-blocklist',
        ...(process.platform === 'darwin' ? ['--use-angle=metal'] : []),
        'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    const address = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Chrome did not open its DevTools port.')), BROWSER_START_TIMEOUT_MS);
        let output = '';
        child.stderr.on('data', (chunk) => {
            output += chunk;
            const match = /DevTools listening on (ws:\S+)/.exec(output);
            if (match) {
                clearTimeout(timer);
                resolve(match[1]);
            }
        });
        child.on('error', reject);
        child.on('exit', (code) => reject(new Error(`Chrome exited with code ${code}.\n${output.slice(-2000)}`)));
    });
    return { child, address };
}

/** The few DevTools calls this needs, over Node's own WebSocket. */
async function connect(address) {
    const socket = new WebSocket(address);
    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', () => reject(new Error('Could not connect to Chrome.')), { once: true });
    });
    let lastId = 0;
    const calls = new Map();
    const listeners = new Set();
    socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        const call = calls.get(message.id);
        if (call) {
            calls.delete(message.id);
            if (message.error) {
                call.reject(new Error(message.error.message));
            } else {
                call.resolve(message.result);
            }
        } else {
            listeners.forEach((listener) => listener(message));
        }
    });
    socket.addEventListener('close', () => {
        calls.forEach((call) => call.reject(new Error('Chrome closed the connection.')));
        calls.clear();
    });
    return {
        send: (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
            if (socket.readyState !== WebSocket.OPEN) {
                reject(new Error('Chrome closed the connection.'));
                return;
            }
            const id = ++lastId;
            calls.set(id, { resolve, reject });
            socket.send(JSON.stringify({ id, method, params, sessionId }));
        }),
        listen: (listener) => listeners.add(listener),
        close: () => socket.close(),
    };
}

async function openPage(devtools, url) {
    const { targetId } = await devtools.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await devtools.send('Target.attachToTarget', { targetId, flatten: true });
    const loaded = new Promise((resolve) => {
        devtools.listen((message) => {
            if (message.sessionId === sessionId && message.method === 'Page.loadEventFired') {
                resolve();
            }
        });
    });
    await devtools.send('Page.enable', {}, sessionId);
    await devtools.send('Runtime.enable', {}, sessionId);
    await devtools.send('Page.navigate', { url }, sessionId);
    await loaded;
    devtools.listen((message) => {
        const text = message.method === 'Runtime.consoleAPICalled' ? message.params.args[0]?.value : null;
        if (typeof text === 'string' && text.startsWith(PROGRESS_PREFIX)) {
            showProgress(JSON.parse(text.slice(PROGRESS_PREFIX.length)));
        }
    });
    /** Calls a function of slice-page.ts with JSON arguments. */
    return async (name, ...args) => {
        const { result, exceptionDetails } = await devtools.send('Runtime.evaluate', {
            expression: `import('/src/cli/slice-page.ts').then((page) => page.${name}(...${JSON.stringify(args)}))`,
            awaitPromise: true,
            returnByValue: true,
        }, sessionId);
        if (exceptionDetails) {
            // The first line of an Error's description; the stack is the page's.
            const description = exceptionDetails.exception?.description ?? exceptionDetails.text;
            throw new Error(description.split('\n    at ')[0].replace(/^Error: /, ''));
        }
        return result.value;
    };
}

function showProgress({ name, overall, detail }) {
    if (process.stderr.isTTY) {
        process.stderr.write(`\r\x1b[K${name}: ${Math.round(overall * 100)}% ${detail}`);
    }
}

function clearProgress() {
    if (process.stderr.isTTY) {
        process.stderr.write('\r\x1b[K');
    }
}

/** `--out` names a file when it ends in .gcode, and a folder otherwise. */
async function resolveOutput(out, files) {
    if (!out?.endsWith('.gcode') || (existsSync(out) && (await stat(out)).isDirectory())) {
        const folder = path.resolve(out ?? '.');
        await mkdir(folder, { recursive: true });
        return files.map((file) => path.join(folder, file.filename));
    }
    if (files.length > 1) {
        throw new UsageError(`${files.length} files cannot all be ${out}; give --out a folder.`);
    }
    await mkdir(path.dirname(path.resolve(out)), { recursive: true });
    return [path.resolve(out)];
}

async function main() {
    const options = readArguments();
    if (options.help) {
        console.log(USAGE);
        return;
    }
    if (options.out?.endsWith('.gcode') && (options.scenes.length > 1 || options['all-variants'])) {
        throw new UsageError('Several files cannot share one name; give --out a folder.');
    }

    const cleanups = [];
    const cleanUp = async () => {
        for (const step of cleanups.splice(0).reverse()) {
            // One failing must not keep the others from running, or the process alive.
            await Promise.resolve().then(step).catch((error) => console.error(`Cleaning up: ${error.message}`));
        }
    };
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => void cleanUp().finally(() => process.exit(130)));
    }

    try {
        const server = await createServer({
            logLevel: 'error',
            // Apart from the app's dev server, which may be running: two servers would rewrite each
            // other's cache. The entry lets Vite bundle the dependencies before the page asks for them.
            cacheDir: 'node_modules/.vite-slice',
            optimizeDeps: { entries: ['src/cli/slice-page.ts'] },
            server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null, open: false },
        });
        cleanups.push(() => server.close());
        await server.listen();
        const { port } = server.httpServer.address();

        const profile = mkdtempSync(path.join(os.tmpdir(), 'implicit-slice-'));
        cleanups.push(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
        const chrome = startChrome(profile);
        cleanups.push(() => new Promise((resolve) => {
            if (chrome.child.exitCode !== null) {
                resolve();
                return;
            }
            const timer = setTimeout(() => chrome.child.kill('SIGKILL'), 3000);
            chrome.child.once('exit', () => {
                clearTimeout(timer);
                resolve();
            });
        }));
        const devtools = await connect(await chrome.address);
        // Asked to close, Chrome stops its helpers too; killed, they go on writing the profile for a moment.
        cleanups.push(() => devtools.send('Browser.close').catch(() => {}).finally(() => devtools.close()));
        const call = await openPage(devtools, `http://127.0.0.1:${port}/scripts/slice.html`);

        if (options.list) {
            for (const scene of await call('listScenes')) {
                console.log([scene.id, ...scene.variants.map((variant) => `  --variant ${JSON.stringify(variant)}`)].join('\n'));
            }
            return;
        }

        const failures = [];
        for (const scene of options.scenes) {
            try {
                const files = await call('sliceScene', scene, options['all-variants'] ? 'all' : [options.variant ?? null]);
                clearProgress();
                const targets = await resolveOutput(options.out, files);
                for (const [index, file] of files.entries()) {
                    const pieces = [];
                    for (let from = 0; from < file.length; from += READ_CHUNK) {
                        pieces.push(await call('readGcode', index, from, from + READ_CHUNK));
                    }
                    await writeFile(targets[index], pieces.join(''));
                    file.warnings.forEach((warning) => console.error(`${scene}: ${warning}`));
                    console.log(targets[index]);
                }
            } catch (error) {
                if (error instanceof UsageError) {
                    throw error;
                }
                clearProgress();
                failures.push(scene);
                console.error(`${scene}: ${error.message}`);
            }
        }
        if (failures.length > 0) {
            process.exitCode = 1;
        }
    } finally {
        await cleanUp();
    }
}

try {
    await main();
} catch (error) {
    console.error(error.message);
    if (error instanceof UsageError) {
        console.error(USAGE);
    }
    process.exitCode = 1;
}
