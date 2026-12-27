/**
 * Everything between a configured scene and a printer: the generated G-code
 * artifact and whether it still matches the scene, the toolpath preview,
 * postprocess auto-update, the printer connection (Moonraker or the Bambu
 * Connect handoff folder) and the commands that generate, download, send and
 * benchmark.
 */

import { tick } from 'svelte';

import { sendPlateToBambuConnect } from './bambu-send';
import { formatEta } from './helpers';
import {
    applyPrinterModelConnectionDefaults as resolvePrinterConnectionDefaults,
    checkPrinterAvailability,
    isPrinterConfigured,
    persistPrinterTarget,
    readPrinterTarget,
    type PrinterTarget,
} from './printer-connection';
import { SliceEtaEstimator } from './slice-eta';
import type { PrinterConnectionKind } from '../core/bambu/connection-kind';
import { buildZipArchive, type ZipEntry } from '../core/bambu/zip';
import type { FilamentProfile } from '../core/filament-profiles';
import type { PrinterModel } from '../core/printer-models';
import type { SceneBundle } from '../core/shader-pipeline';
import type { StudioController } from '../studio-controller';
import type { SceneConfigView, SourceRevision, ToolpathPreviewView } from '../studio/types';
import {
    describeHandoffPathProblem,
    isBambuHandoffSupported,
    pickBambuHandoffFolder as openBambuHandoffFolderPicker,
    reconnectBambuHandoffFolder,
    restoreBambuHandoffFolder,
    type BambuHandoffFolder,
    type BambuHandoffFolderStatus,
} from '../ui/bambu-handoff';
import { downloadBlob, downloadTextFile, uploadGcodeToMoonraker } from '../ui/file-export';
import type { createStatusModel } from '../ui/status-model';
import type { createWorkspaceStore } from '../ui/workspace-store';

type StatusModel = ReturnType<typeof createStatusModel>;
type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;
type ProgressReporter = (update: { percent: number; phaseLabel: string; detail: string }) => void;
type BuiltArtifact = { filename: string; gcode: string; bytes: number; points: number; warnings: string[] };

interface GeneratedGcodeArtifact {
    filename: string;
    gcode: string;
    bytes: number;
    points: number;
    warnings: string[];
    sliceSignature: string;
    postprocessSignature: string;
}

export interface PrintSessionDeps {
    studio: StudioController;
    status: StatusModel;
    workspace: WorkspaceStore;
    sceneId: () => string;
    activeSceneBundle: () => SceneBundle | null;
    config: () => SceneConfigView;
    printerModels: () => PrinterModel[];
    filamentProfiles: () => FilamentProfile[];
    actionPending: () => boolean;
    /** The commits of the sources, for the G-code header. */
    readSourceRevisions: () => Promise<SourceRevision[]>;
}

// Each signature takes its inputs as arguments so a $derived over it tracks them.
function buildSliceSignature(id: string, bundle: SceneBundle | null, view: SceneConfigView): string {
    return JSON.stringify({
        sceneId: id,
        // Named in the file, so another variant is another file even at the same values.
        variant: view.variant?.name ?? null,
        // Every file: a shape program's structure lives in scene.ts.
        sceneFiles: bundle?.files ?? {},
        uniformValues: view.uniformValues,
        settings: view.settings,
    });
}

function buildPostprocessSignature(view: SceneConfigView): string {
    return JSON.stringify(view.pipeline.map((step) => ({
        name: step.name,
        scriptId: step.scriptId,
        enabled: step.enabled,
        params: step.params,
        error: step.error,
    })));
}

export function createPrintSession(deps: PrintSessionDeps) {
    const { studio, status, workspace } = deps;

    let printerTarget = $state<PrinterTarget>({
        kind: 'moonraker',
        baseUrl: '',
        apiKey: '',
        uploadPath: '',
        autoStartPrint: true,
        handoffFolderPath: '',
    });
    let bambuHandoffFolder = $state<BambuHandoffFolder | null>(null);
    let bambuHandoffStatus = $state<BambuHandoffFolderStatus>('none');
    let printerAvailable = $state(false);
    let artifact = $state<GeneratedGcodeArtifact | null>(null);
    let sliceDebugSnapshot = $state(studio.getLastSliceDebugSnapshot());
    let toolpathPreview = $state<ToolpathPreviewView | null>(null);
    let autoUpdate = $state(false);
    let autoUpdatePending = $state(false);
    let autoUpdateTimer: number | null = null;
    let availabilityPoll: number | null = null;

    const printerConfigured = $derived(isPrinterConfigured(printerTarget));
    const bambuHandoff = $derived.by((): { folderName: string | null; problem: string | null } => {
        const folder = bambuHandoffFolder;
        const folderName = folder?.name ?? null;
        if (printerTarget.kind !== 'bambu-connect') {
            return { folderName, problem: null };
        }
        if (!isBambuHandoffSupported()) {
            return { folderName, problem: 'This browser has no File System Access API; Bambu handoff needs Chrome or Edge.' };
        }
        if (!folder) {
            return { folderName, problem: 'Choose a handoff folder, then enter its absolute path.' };
        }
        return { folderName, problem: describeHandoffPathProblem(printerTarget.handoffFolderPath, folder.name) };
    });
    // Bambu Connect has nothing to probe: readiness is the handoff folder plus
    // a path that agrees with it. A revoked permission is recoverable from the
    // send click itself, so it does not gate the button.
    const printerReady = $derived(printerTarget.kind === 'bambu-connect' ? bambuHandoff.problem === null : printerAvailable);
    const sliceSignature = $derived(buildSliceSignature(deps.sceneId(), deps.activeSceneBundle(), deps.config()));
    const postprocessSignature = $derived(buildPostprocessSignature(deps.config()));
    const hasArtifactForSlice = $derived(Boolean(artifact && artifact.sliceSignature === sliceSignature));
    const hasArtifactForState = $derived(Boolean(
        artifact && artifact.sliceSignature === sliceSignature && artifact.postprocessSignature === postprocessSignature,
    ));

    $effect(() => {
        if (autoUpdatePending && !deps.actionPending()) {
            autoUpdatePending = false;
            queueAutoUpdate();
        }
    });

    function persistTarget(): void {
        persistPrinterTarget(printerTarget);
    }

    async function refreshPrinterAvailability(): Promise<void> {
        printerAvailable = await checkPrinterAvailability(printerTarget);
    }

    async function applyPrinterModelConnectionDefaults(printerModelId: string): Promise<void> {
        const model = deps.printerModels().find((candidate) => candidate.id === printerModelId);
        const next = resolvePrinterConnectionDefaults(model, printerTarget);
        if (!next) {
            return;
        }
        printerTarget = next;
        persistTarget();
        await refreshPrinterAvailability();
    }

    function refreshToolpathPreview(): void {
        toolpathPreview = studio.getToolpathPreviewView();
    }

    function readSliceDebugSnapshot(): void {
        sliceDebugSnapshot = studio.getLastSliceDebugSnapshot();
        if (sliceDebugSnapshot) {
            workspace.selectTab('output');
        }
    }

    function clearSliceDebugSnapshot(): void {
        sliceDebugSnapshot = null;
    }

    function setArtifactForCurrentState(built: BuiltArtifact): void {
        artifact = { ...built, sliceSignature, postprocessSignature };
        refreshToolpathPreview();
    }

    /**
     * Read at each build: commits and edits happen outside the app. Failing
     * to read them must not stop a slice; the header then says "unknown".
     */
    async function refreshSourceRevisions(): Promise<void> {
        studio.setSourceRevisions(await deps.readSourceRevisions().catch(() => []));
    }

    async function buildFullArtifact(reportProgress: ProgressReporter): Promise<BuiltArtifact> {
        await refreshSourceRevisions();
        const eta = new SliceEtaEstimator();
        return studio.buildVaseGcodeArtifact(sliceSignature, (update) => {
            const etaSeconds = eta.observe(update);
            reportProgress({
                percent: Math.max(0, Math.min(1, update.overall)) * 100,
                phaseLabel: update.phaseLabel,
                detail: etaSeconds !== null ? `${update.detail} ETA ${formatEta(etaSeconds)}` : update.detail,
            });
        });
    }

    async function buildUpdatedArtifact(reportProgress: ProgressReporter): Promise<BuiltArtifact> {
        reportProgress({ percent: 12, phaseLabel: 'Postprocess', detail: 'Applying updated postprocess pipeline...' });
        await Promise.all([tick(), refreshSourceRevisions()]);
        const built = await studio.buildVaseGcodeArtifactFromCachedBase(sliceSignature);
        reportProgress({ percent: 100, phaseLabel: 'Finalizing', detail: 'Updated G-code artifact is ready.' });
        return built;
    }

    async function generate(): Promise<void> {
        const updateFromCachedSlice = hasArtifactForSlice && !hasArtifactForState;
        await status.runCommand(updateFromCachedSlice ? 'Updating G-code...' : 'Generating G-code...', async (reportProgress) => {
            try {
                const built = updateFromCachedSlice ? await buildUpdatedArtifact(reportProgress) : await buildFullArtifact(reportProgress);
                setArtifactForCurrentState(built);
                const actionVerb = updateFromCachedSlice ? 'Updated' : 'Generated';
                return `${actionVerb} ${built.filename} (${(built.bytes / 1024).toFixed(1)} KB, ${built.points} points). Use Download to save locally.`;
            } finally {
                readSliceDebugSnapshot();
            }
        });
    }

    async function download(): Promise<void> {
        if (!artifact || !hasArtifactForState) {
            status.setWorkspaceStatus('Generate or Update first, then download.');
            return;
        }
        const current = artifact;
        await status.runCommand('Downloading G-code...', async () => {
            downloadTextFile(current.filename, current.gcode);
            return `Downloaded ${current.filename} (${(current.bytes / 1024).toFixed(1)} KB).`;
        });
    }

    /**
     * Slices every variant of the scene, as picking each in the top bar
     * would, into one zip of G-code. The variant and overrides in use come
     * back at the end.
     */
    async function downloadVariants(): Promise<void> {
        const sceneId = deps.sceneId();
        const names = deps.config().variantNames;
        const before = studio.exportOverrides();
        const overridden = deps.config().overrideCount > 0;
        await status.runCommand(`Slicing ${names.length} variant${names.length === 1 ? '' : 's'}...`, async (reportProgress) => {
            await refreshSourceRevisions();
            const files: ZipEntry[] = [];
            const warned: string[] = [];
            try {
                for (const [index, name] of names.entries()) {
                    if (deps.sceneId() !== sceneId) {
                        throw new Error('The scene changed while its variants were being sliced; nothing was downloaded.');
                    }
                    studio.restoreOverrides(before);
                    studio.selectVariant(name);
                    const built = await studio.buildVaseGcodeArtifact(`variant:${name}`, (update) => reportProgress({
                        percent: ((index + Math.max(0, Math.min(1, update.overall))) / names.length) * 100,
                        phaseLabel: `${index + 1}/${names.length} ${name}`,
                        detail: update.detail,
                    })).catch((error: unknown) => {
                        throw new Error(`Variant '${name}': ${error instanceof Error ? error.message : String(error)}`);
                    });
                    files.push({ path: built.filename, data: new TextEncoder().encode(built.gcode), compress: true });
                    if (built.warnings.length > 0) {
                        warned.push(name);
                    }
                }
            } finally {
                if (deps.sceneId() === sceneId) {
                    studio.restoreOverrides(before);
                    studio.clearToolpath();
                    artifact = null;
                    refreshToolpathPreview();
                }
            }
            const archive = await buildZipArchive(files);
            const filename = `${sceneId}-variants.zip`;
            downloadBlob(filename, new Blob([archive as BlobPart], { type: 'application/zip' }));
            return `Downloaded ${filename}: ${files.length} G-code file${files.length === 1 ? '' : 's'} (${(archive.length / 1024).toFixed(1)} KB).`
                + (overridden ? ' This session\'s overrides went into them, wherever the variant does not set the value.' : '')
                + (warned.length > 0 ? ` The slicer warned about ${warned.join(', ')}; the warnings are in the files' headers.` : '');
        });
    }

    async function sendToPrinter(): Promise<void> {
        if (printerTarget.kind === 'bambu-connect') {
            await sendToBambuConnect();
            return;
        }
        if (!printerConfigured) {
            status.setWorkspaceStatus('Set Moonraker URL in Machine > Printer Connection to enable Print.');
            return;
        }
        if (!printerAvailable) {
            await refreshPrinterAvailability();
        }
        if (!printerAvailable) {
            status.setWorkspaceStatus(`Printer is not reachable at ${printerTarget.baseUrl}.`);
            return;
        }
        await executeSend(printerTarget);
    }

    /**
     * Runs inside the click handler on purpose: a folder whose permission
     * lapsed between sessions can only be re-granted from a user gesture.
     */
    async function sendToBambuConnect(): Promise<void> {
        if (!bambuHandoffFolder) {
            status.setWorkspaceStatus('Choose a handoff folder in Machine > Printer Connection first.');
            return;
        }
        if (bambuHandoffStatus !== 'connected') {
            if (!(await reconnectBambuHandoffFolder(bambuHandoffFolder))) {
                status.setWorkspaceStatus('Write permission for the handoff folder was denied.');
                return;
            }
            bambuHandoffStatus = 'connected';
        }
        const pathProblem = describeHandoffPathProblem(printerTarget.handoffFolderPath, bambuHandoffFolder.name);
        if (pathProblem) {
            status.setWorkspaceStatus(pathProblem);
            return;
        }
        await executeSend(printerTarget);
    }

    async function executeSend(configuredTarget: PrinterTarget): Promise<void> {
        const canSendCached = Boolean(artifact && hasArtifactForState);
        await status.runCommand(canSendCached ? 'Sending to printer...' : 'Preparing and sending...', async (reportProgress) => {
            try {
                const scaled: ProgressReporter = (next) => reportProgress({ ...next, percent: Math.min(92, Math.max(0, next.percent * 0.92)) });
                const built = canSendCached && artifact
                    ? artifact
                    : hasArtifactForSlice && !hasArtifactForState
                        ? await buildUpdatedArtifact(scaled)
                        : await buildFullArtifact(scaled);
                if (!canSendCached) {
                    setArtifactForCurrentState(built);
                }

                if (configuredTarget.kind === 'bambu-connect') {
                    if (!bambuHandoffFolder) {
                        throw new Error('No handoff folder is connected.');
                    }
                    reportProgress({ percent: 96, phaseLabel: 'Package', detail: `Packing ${built.filename} into a Bambu plate...` });
                    const config = deps.config();
                    const sendResult = await sendPlateToBambuConnect({
                        filename: built.filename,
                        gcode: built.gcode,
                        settings: config.settings,
                        printerModel: deps.printerModels().find((model) => model.id === config.settings.printerModelId),
                        filamentProfile: deps.filamentProfiles().find((profile) => profile.id === config.settings.filamentProfileId),
                        folder: bambuHandoffFolder,
                        handoffFolderPath: configuredTarget.handoffFolderPath,
                    });
                    return `Wrote ${sendResult.packageFilename} (${sendResult.summary}) and opened Bambu Connect. Press Print there to start the job.`;
                }

                reportProgress({ percent: 96, phaseLabel: 'Upload', detail: `Uploading ${built.filename} to ${configuredTarget.baseUrl}...` });
                const uploadResult = await uploadGcodeToMoonraker(built.filename, built.gcode, {
                    baseUrl: configuredTarget.baseUrl,
                    apiKey: configuredTarget.apiKey,
                    print: configuredTarget.autoStartPrint,
                    path: configuredTarget.uploadPath,
                });
                const actionSuffix = uploadResult.printStarted
                    ? 'Print started.'
                    : uploadResult.printQueued
                        ? 'Print queued.'
                        : 'Upload complete.';
                return `Sent ${built.filename} to ${uploadResult.root}/${uploadResult.path}. ${actionSuffix}`;
            } finally {
                readSliceDebugSnapshot();
            }
        });
    }

    async function benchmark(iterationsSetting: number, warmupsSetting: number): Promise<void> {
        const iterations = Math.max(1, iterationsSetting || 1);
        const warmups = Math.max(0, warmupsSetting || 0);
        const measuredLabel = `${iterations} measured run${iterations === 1 ? '' : 's'}`;
        const warmupLabel = `${warmups} warmup run${warmups === 1 ? '' : 's'}`;
        await status.runCommand(`Benchmarking ${measuredLabel} after ${warmupLabel}...`, async () => {
            const summary = await studio.benchmarkVaseGcode(iterations, warmups);
            sliceDebugSnapshot = studio.getLastSliceDebugSnapshot();
            refreshToolpathPreview();
            return `Benchmark settled on ${summary.measuredRuns} measured run${summary.measuredRuns === 1 ? '' : 's'} after ${summary.warmupRuns} warmup run${summary.warmupRuns === 1 ? '' : 's'}: avg ${summary.averageMs.toFixed(1)} ms, median ${summary.medianMs.toFixed(1)} ms, min ${summary.minMs.toFixed(1)} ms, max ${summary.maxMs.toFixed(1)} ms, spread ${summary.spreadMs.toFixed(1)} ms. Phase avg: sample ${summary.averageContourSamplingMs.toFixed(1)} ms, toolpath ${summary.averageToolpathBuildMs.toFixed(1)} ms, gcode ${summary.averageGcodeBuildMs.toFixed(1)} ms. Last output: ${(summary.bytes / 1024).toFixed(1)} KB, ${summary.points} points, ${summary.layers} layers.`;
        });
    }

    /** Regenerates a little after a postprocess change, when auto-update is on and only postprocessing changed. */
    function queueAutoUpdate(): void {
        if (!autoUpdate || !hasArtifactForSlice || hasArtifactForState) {
            return;
        }
        if (deps.actionPending()) {
            autoUpdatePending = true;
            return;
        }
        if (autoUpdateTimer !== null) {
            window.clearTimeout(autoUpdateTimer);
        }
        autoUpdateTimer = window.setTimeout(() => {
            autoUpdateTimer = null;
            if (!autoUpdate || !hasArtifactForSlice || hasArtifactForState || deps.actionPending()) {
                return;
            }
            void generate();
        }, 300);
    }

    function clearAutoUpdateTimer(): void {
        if (autoUpdateTimer !== null) {
            window.clearTimeout(autoUpdateTimer);
            autoUpdateTimer = null;
        }
    }

    return {
        get printerTarget() {
            return printerTarget;
        },
        get bambuHandoffStatus() {
            return bambuHandoffStatus;
        },
        get bambuHandoff() {
            return bambuHandoff;
        },
        get printerConfigured() {
            return printerConfigured;
        },
        get printerReady() {
            return printerReady;
        },
        get sliceDebugSnapshot() {
            return sliceDebugSnapshot;
        },
        get toolpathPreview() {
            return toolpathPreview;
        },
        /** What the slicer said about the current slice; empty once the scene or settings move on. */
        get sliceWarnings(): string[] {
            return artifact && hasArtifactForSlice ? artifact.warnings : [];
        },
        get hasArtifactForState() {
            return hasArtifactForState;
        },
        get generateActionLabel() {
            return hasArtifactForSlice && !hasArtifactForState ? 'Update' : 'Generate';
        },
        get printActionLabel() {
            return printerTarget.kind === 'bambu-connect' ? 'Send to Bambu Connect' : 'Print';
        },
        get autoUpdate() {
            return autoUpdate;
        },

        generate,
        download,
        downloadVariants,
        sendToPrinter,
        benchmark,
        refreshToolpathPreview,
        clearSliceDebugSnapshot,
        applyPrinterModelConnectionDefaults,

        /** Turns postprocess auto-update on (queueing a pass) or off (dropping a pending one). */
        setAutoUpdate(value: boolean): void {
            autoUpdate = value;
            if (value) {
                queueAutoUpdate();
                return;
            }
            clearAutoUpdateTimer();
            autoUpdatePending = false;
        },

        /** After a postprocess change: waits for the signatures to update, then checks auto-update. */
        schedulePostprocessAutoUpdate(): void {
            void tick().then(queueAutoUpdate);
        },

        updateConnectionString(key: 'baseUrl' | 'apiKey' | 'uploadPath' | 'handoffFolderPath', value: string): void {
            printerTarget = { ...printerTarget, [key]: value.trim() };
            persistTarget();
            if (key === 'baseUrl' || key === 'apiKey') {
                void refreshPrinterAvailability();
            }
        },

        updateConnectionKind(kind: PrinterConnectionKind): void {
            printerTarget = { ...printerTarget, kind };
            persistTarget();
            void refreshPrinterAvailability();
        },

        updateConnectionAutoStart(value: boolean): void {
            printerTarget = { ...printerTarget, autoStartPrint: value };
            persistTarget();
        },

        async pickBambuHandoffFolder(): Promise<void> {
            if (!isBambuHandoffSupported()) {
                status.setWorkspaceStatus('This browser has no File System Access API; Bambu handoff needs Chrome or Edge.');
                return;
            }
            try {
                const folder = await openBambuHandoffFolderPicker();
                bambuHandoffFolder = folder;
                bambuHandoffStatus = 'connected';
                status.setWorkspaceStatus(`Handoff folder set to "${folder.name}". Enter its absolute path so Bambu Connect can find the file.`);
            } catch (error) {
                // An aborted picker is a normal cancel, not a failure.
                if (error instanceof DOMException && error.name === 'AbortError') {
                    return;
                }
                status.setWorkspaceStatus(error instanceof Error ? error.message : 'Could not open the folder picker.');
            }
        },

        selectToolpathChannel(key: string): void {
            if (studio.setToolpathColorChannel(key)) {
                refreshToolpathPreview();
            }
        },

        // The scrubber and the auto-scale toggle both move the ramp domain, so
        // the legend has to be re-read after either.
        setToolpathLayerRange(minLayer: number, maxLayer: number): void {
            studio.setToolpathLayerRange(minLayer, maxLayer);
            refreshToolpathPreview();
        },

        setToolpathAutoScale(autoScale: boolean): void {
            studio.setToolpathAutoScaleDomain(autoScale);
            refreshToolpathPreview();
        },

        /** Reads the stored printer connection and handoff folder, then polls the printer. */
        async start(printerModelId: string): Promise<void> {
            printerTarget = readPrinterTarget();
            if (!isPrinterConfigured(printerTarget)) {
                await applyPrinterModelConnectionDefaults(printerModelId);
            }
            const restored = await restoreBambuHandoffFolder();
            bambuHandoffFolder = restored.folder;
            bambuHandoffStatus = restored.status;
            await refreshPrinterAvailability();
        },

        startAvailabilityPolling(): void {
            availabilityPoll ??= window.setInterval(() => {
                void refreshPrinterAvailability();
            }, 12000);
        },

        dispose(): void {
            clearAutoUpdateTimer();
            if (availabilityPoll !== null) {
                window.clearInterval(availabilityPoll);
                availabilityPoll = null;
            }
        },
    };
}

export type PrintSession = ReturnType<typeof createPrintSession>;
