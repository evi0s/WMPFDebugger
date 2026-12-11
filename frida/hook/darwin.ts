// macOS arm64 (AAPCS64)
import { HookConfig, HookOptions } from "./common/config";
import { patchOnLoadStart } from "./common/loadstart";
import { patchLegacyCDPFilter } from "./common/cdpfilter";

rpc.exports = {
    install(config: HookConfig, options: HookOptions) {
        // arm64 returns the result string through x8, which is not an
        // argument register, so the win32 / linux replacement does not apply
        if (config.CastToJsonHookOffset) {
            throw new Error("CastToJsonHookOffset is not supported on darwin yet");
        }

        const base = Process.getModuleByName("WeChatAppEx Framework").base;
        patchOnLoadStart(base.add(config.LoadStartHookOffset), config, options);
        patchLegacyCDPFilter(base.add(config.CDPFilterHookOffset));
    },
};
