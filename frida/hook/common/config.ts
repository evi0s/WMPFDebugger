// offsets of one WMPF build, see frida/config/<platform>/addresses.<version>.json
export type HookConfig = {
    Version: number;
    LoadStartHookOffset: string;
    CDPFilterHookOffset: string;
    CastToJsonHookOffset?: string;
    // legacy layout: [launch config x3, remote debug config x2, scene]
    SceneOffsets?: number[];
    MiniAppConfigStructOffsets?: {
        LaunchConfigOffsets: number[];
        RemoteDebugConfigOffsets: number[];
        SceneOffset: number;
        WebSocketURLStringOffset: number;
        RemoteDebugModeOffset: number;
    };
};

// runtime options passed from the host
export type HookOptions = {
    debugPort: number;
};
