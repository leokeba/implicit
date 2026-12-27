import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '../styles.css';

import App from './App.svelte';
import type { ParityOptions } from './core/shape/parity';
import { StudioController } from './studio-controller';
import { mount } from 'svelte';

const target = document.getElementById('app');

if (!target) {
    throw new Error('Application root was not found.');
}

const studio = new StudioController();
mount(App, {
    target,
    props: {
        studio,
    },
});

if (import.meta.env.DEV) {
    // Console dev tools, e.g. `await implicitDev.parity('lamp_shade', 'lamp_shade_glsl')`.
    (window as unknown as { implicitDev: unknown }).implicitDev = {
        parity: (sceneA: string, sceneB: string, options?: ParityOptions) => studio.measureSceneParity(sceneA, sceneB, options),
        bound: (sceneId: string, options?: ParityOptions) => studio.measureSceneBound(sceneId, options),
        graph: (sceneId?: string) => studio.reportShapeGraphs(sceneId),
        /** Checks the Sun workbench against published and exact answers. */
        sun: async () => (await import('./sun/validate')).validateSun(),
    };
}

if (import.meta.hot) {
    let reloadScheduled = false;

    import.meta.hot.on('vite:beforeUpdate', (payload: unknown) => {
        if (reloadScheduled || typeof window === 'undefined') {
            return;
        }

        const updates = (payload as { updates?: Array<{ path?: unknown }> } | undefined)?.updates;
        const sourceUpdateDetected = Array.isArray(updates)
            && updates.some((update) => {
                const path = typeof update?.path === 'string' ? update.path : '';
                return path.includes('/src/') || path.endsWith('/styles.css');
            });

        if (!sourceUpdateDetected) {
            return;
        }

        reloadScheduled = true;
        window.location.reload();
    });
}
