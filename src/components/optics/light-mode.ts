/**
 * Entry point of the light workbench, loaded with a dynamic import so slicing
 * sessions never download the tracer (OPTICS-PLAN.md section 3).
 */
export { default as LightPanel } from './LightPanel.svelte';
export { default as PictureView } from './PictureView.svelte';
export { LightSession, type LightSessionHost } from '../../optics/light-session';
