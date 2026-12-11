import { HookConfig, HookOptions } from "./config";
import { readPointerChain, writeStdString } from "./memory";

// 1000: from issue #83 <-- will crash the process
// 1007: from issue #80
// 1008: from issue #53
// 1011: scan QR code
// 1012: recognize QR code from long-pressed image (issue #128)
// 1027: from issue #78
// 1035: from issue #78
// 1037: opened from another mini program
// 1053: from issue #25
// 1074: from issue #32
// 1145: from search
// 1178: from phone (issue #117)
// 1256: from recent
// 1260: from frequently used
// 1302: from services
// 1308: minigame?
const sceneNumberArray = [
    1005, 1007, 1008, 1011, 1012, 1027, 1035, 1037, 1053, 1074, 1145, 1178,
    1256, 1260, 1302, 1308,
];

const patchScene = (miniappScenePtr: NativePointer) => {
    const scene = miniappScenePtr.readInt();
    if (!sceneNumberArray.includes(scene)) {
        return false;
    }

    send(`[hook] scene: ${scene}`);
    send("[hook] hook scene condition -> 1101");
    miniappScenePtr.writeInt(1101);
    return true;
};

const patchMiniAppConfig = (
    indexContainer: NativePointer,
    config: HookConfig,
    options: HookOptions,
) => {
    // legacy scene config
    if (config.SceneOffsets) {
        const offsets = config.SceneOffsets;
        const remoteDebugConfigPtr = readPointerChain(
            indexContainer,
            offsets.slice(0, 5),
        );
        patchScene(remoteDebugConfigPtr.add(offsets[5]));
        return;
    }

    // later wmpf builds
    const offsets = config.MiniAppConfigStructOffsets!;
    const miniappLaunchConfigPtr = readPointerChain(
        indexContainer,
        offsets.LaunchConfigOffsets,
    );
    const remoteDebugConfigPtr = readPointerChain(
        miniappLaunchConfigPtr,
        offsets.RemoteDebugConfigOffsets,
    );
    if (!patchScene(remoteDebugConfigPtr.add(offsets.SceneOffset))) {
        return;
    }

    // setup the websocket back connection URL for new flue builds
    const websocketUrl = `ws://localhost:${options.debugPort}`;
    writeStdString(
        miniappLaunchConfigPtr.add(offsets.WebSocketURLStringOffset),
        websocketUrl,
    );
    send(`[hook] websocket url -> ${websocketUrl}`);

    const remoteDebugModePtr = remoteDebugConfigPtr.add(
        offsets.RemoteDebugModeOffset,
    );
    send(`[hook] remote debug mode: ${remoteDebugModePtr.readInt()} -> 1`);
    remoteDebugModePtr.writeInt(1);
};

// xref: AppletIndexContainer::OnLoadStart
export const patchOnLoadStart = (
    address: NativePointer,
    config: HookConfig,
    options: HookOptions,
) => {
    Interceptor.attach(address, {
        onEnter(args) {
            send(
                `[interceptor] AppletIndexContainer::OnLoadStart onEnter, ` +
                    `indexContainer.this: ${args[0]}`,
            );
            // write debug_flag to 0x1
            if (args[1].and(0xff).toInt32() !== 1) {
                args[1] = args[1].and(ptr("0xffffffffffffff00")).or(1);
            }
            patchMiniAppConfig(args[0], config, options);
        },
    });
};
