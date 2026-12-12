import { CliOptions } from "./cli";

type Logger = {
    info: (...messages: unknown[]) => void;
    error: (...messages: unknown[]) => void;
    main_debug: (...messages: unknown[]) => void;
    frida_debug: (...messages: unknown[]) => void;
};

const create_logger = (options: CliOptions): Logger => ({
    // everything goes to stderr, stdout belongs to the plugins
    info: (...messages) => {
        console.error(...messages);
    },
    error: (...messages) => {
        console.error(...messages);
    },
    main_debug: (...messages) => {
        if (options.debugMain) {
            console.error(...messages);
        }
    },
    frida_debug: (...messages) => {
        if (options.debugFrida) {
            console.error(...messages);
        }
    },
});

export { Logger, create_logger };
