import type { Disposable } from "../plugin-api";

// a listener that throws (or rejects) must not affect the other listeners,
// nor the code that emits
class Emitter<T = void> {
    private listeners = new Set<(value: T) => unknown>();

    constructor(private onError: (error: unknown) => void) {}

    on(listener: (value: T) => unknown): Disposable {
        this.listeners.add(listener);
        return {
            dispose: () => {
                this.listeners.delete(listener);
            },
        };
    }

    emit(value: T) {
        for (const listener of [...this.listeners]) {
            this.call(listener, value);
        }
    }

    call(listener: (value: T) => unknown, value: T) {
        try {
            Promise.resolve(listener(value)).catch(this.onError);
        } catch (e) {
            this.onError(e);
        }
    }
}

export { Emitter };
