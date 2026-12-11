// Linux x86_64 (System V ABI)
import { HookConfig, HookOptions } from "./common/config";
import { patchOnLoadStart } from "./common/loadstart";
import { patchLegacyCDPFilter } from "./common/cdpfilter";

// credit: @Redbeanw44602, pr #262
// the result string is returned through a hidden pointer before `this`,
// and the CBOR span is passed by value as (data, length)
const replaceCDPFilter = (address: NativePointer, castToJson: NativePointer) => {
    const castToJsonFunc = new NativeFunction(castToJson, "pointer", [
        "pointer",
        "pointer",
        "pointer",
    ]);
    const callback = new NativeCallback(
        (jsonOut, thiz, cborInput, cborLen) => {
            castToJsonFunc(jsonOut, cborInput, cborLen);
            return jsonOut;
        },
        "pointer",
        ["pointer", "pointer", "pointer", "pointer"],
    );
    Interceptor.replace(address, callback);
};

rpc.exports = {
    install(config: HookConfig, options: HookOptions) {
        const base = Process.getModuleByName("WeChatAppEx").base;
        patchOnLoadStart(base.add(config.LoadStartHookOffset), config, options);

        const cdpFilter = base.add(config.CDPFilterHookOffset);
        if (config.CastToJsonHookOffset) {
            replaceCDPFilter(cdpFilter, base.add(config.CastToJsonHookOffset));
        } else {
            patchLegacyCDPFilter(cdpFilter);
        }
    },
};
