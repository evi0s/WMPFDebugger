import { HookConfig, HookOptions } from "./config";
import {
    readPointerChain,
    readStdString,
    writeStdString,
    writeStdStringShort,
} from "./memory";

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
    // 1232 is the scene observed when opening a game miniapp on Windows 26791.
    if (!sceneNumberArray.includes(scene) && scene !== 1232) {
        return false;
    }

    send(`[hook] scene: ${scene}`);
    send("[hook] hook scene condition -> 1101");
    miniappScenePtr.writeInt(1101);
    return true;
};

// logic is inlined in AppletIndexContainer::OnLoadStart (darwin >= 270416):
//   owner = *(this + OwnerOffset)
//   cfg   = *(*(owner + LaunchConfigOffsets[0]) + LaunchConfigOffsets[1])
//   if (debug && cfg->mode == 1 && cfg->scene == 1101 && !cfg->str440.empty())
//       StartRemoteDebug(...)   // connects to std::string @ owner + WebSocketURLStringOffset
const patchAppletConfig = (
    indexContainer: NativePointer,
    offsets: NonNullable<HookConfig["AppletStructOffsets"]>,
    options: HookOptions,
) => {
    const ownerPtr = indexContainer.add(offsets.OwnerOffset).readPointer();
    const launchConfigPtr = readPointerChain(
        ownerPtr,
        offsets.LaunchConfigOffsets,
    );
    if (launchConfigPtr.isNull()) {
        send("[hook] launch config is null, skipping");
        return;
    }

    if (offsets.DebugStringOffset !== undefined) {
        const debugStr = readStdString(
            launchConfigPtr.add(offsets.DebugStringOffset),
        );
        send(
            `[hook] launch config string@${offsets.DebugStringOffset}: ` +
                JSON.stringify(debugStr),
        );
    }
    const miniappScenePtr = launchConfigPtr.add(offsets.SceneOffset);
    if (!patchScene(miniappScenePtr)) {
        send(
            `[hook] scene ${miniappScenePtr.readInt()} not in whitelist, skipping`,
        );
        return;
    }

    const websocketUrl = `ws://localhost:${options.debugPort}`;
    const websocketUrlStringPtr = ownerPtr.add(
        offsets.WebSocketURLStringOffset,
    );
    send(
        `[hook] websocket url: ` +
            `${JSON.stringify(readStdString(websocketUrlStringPtr))} -> ${websocketUrl}`,
    );
    writeStdStringShort(websocketUrlStringPtr, websocketUrl);

    const remoteDebugModePtr = launchConfigPtr.add(
        offsets.RemoteDebugModeOffset,
    );
    send(`[hook] remote debug mode: ${remoteDebugModePtr.readInt()} -> 1`);
    remoteDebugModePtr.writeInt(1);
};

// WMPF >= 26772 stores a tagged pointer to a libc++ std::string for the URL
let websocketUrlStringPtr: NativePointer | null = null;

const patchMiniAppConfig = (
    indexContainer: NativePointer,
    config: HookConfig,
    options: HookOptions,
) => {
    if (config.AppletStructOffsets) {
        patchAppletConfig(indexContainer, config.AppletStructOffsets, options);
        return;
    }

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
    let miniappScenePtr = remoteDebugConfigPtr.add(offsets.SceneOffset);
    if (offsets.ScenePointerOffset !== undefined) {
        // WMPF >= 26772: the scene lives in a separate object; a null pointer
        // means the shared default scene object, which must not be touched.
        miniappScenePtr = remoteDebugConfigPtr
            .add(offsets.ScenePointerOffset)
            .readPointer();
        if (miniappScenePtr.isNull()) {
            return;
        }
        miniappScenePtr = miniappScenePtr.add(offsets.SceneOffset);
    }
    if (!patchScene(miniappScenePtr)) {
        return;
    }

    // setup the websocket back connection URL for new flue builds
    const websocketUrl = `ws://localhost:${options.debugPort}`;
    if (offsets.WebSocketURLStringOffset !== undefined) {
        writeStdString(
            miniappLaunchConfigPtr.add(offsets.WebSocketURLStringOffset),
            websocketUrl,
        );
    } else if (offsets.WebSocketURLPointerOffset !== undefined) {
        // WMPF >= 26772: tagged pointer to a libc++ std::string. Unset fields
        // share a global default string, so point it at a hook-owned one.
        if (websocketUrlStringPtr === null) {
            websocketUrlStringPtr = Memory.alloc(0x18);
            writeStdStringShort(websocketUrlStringPtr, websocketUrl);
        }
        miniappLaunchConfigPtr
            .add(offsets.WebSocketURLPointerOffset)
            .writePointer(websocketUrlStringPtr);
    }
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
