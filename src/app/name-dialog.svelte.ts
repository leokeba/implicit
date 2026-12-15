/**
 * The app's one prompt: a name, optionally with one of a few choices. Callers
 * await the answer; App.svelte renders `current` as a NameDialog.
 */

export interface NameRequest {
    title: string;
    label: string;
    initial: string;
    hint?: string;
    confirmLabel?: string;
}

export interface NameChoice {
    value: string;
    label: string;
    hint: string;
}

export interface OpenNameDialog extends NameRequest {
    choices?: NameChoice[];
    resolve: (value: string | null, choice: string) => void;
}

export interface NameDialogController {
    /** The open dialog, or null. */
    readonly current: OpenNameDialog | null;
    requestName(options: NameRequest): Promise<string | null>;
    /** A name and one of `choices` (the dialog's radio group). */
    requestNameAndChoice(options: NameRequest & { choices: NameChoice[] }): Promise<{ value: string; choice: string } | null>;
    settle(value: string | null, choice?: string): void;
}

export function createNameDialog(): NameDialogController {
    let current = $state<OpenNameDialog | null>(null);

    return {
        get current() {
            return current;
        },
        requestName(options) {
            return new Promise((resolve) => {
                current = { ...options, resolve: (value) => resolve(value) };
            });
        },
        requestNameAndChoice(options) {
            return new Promise((resolve) => {
                current = { ...options, resolve: (value, choice) => resolve(value === null ? null : { value, choice }) };
            });
        },
        settle(value, choice = '') {
            current?.resolve(value, choice);
            current = null;
        },
    };
}
