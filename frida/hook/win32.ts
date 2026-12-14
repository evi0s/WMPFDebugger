// Windows x86_64 (MSVC ABI)
import { HookConfig, HookOptions } from "./common/config";
import { patchOnLoadStart } from "./common/loadstart";
import { patchLegacyCDPFilter } from "./common/cdpfilter";

const getMainModule = (version: number) =>
    Process.getModuleByName(version >= 13331 ? "flue.dll" : "WeChatAppEx.exe");

// credit: @Redbeanw44602, pr #262
// the result string is returned through a hidden pointer after `this`,
// and the CBOR span is passed by reference
const replaceCDPFilter = (address: NativePointer, castToJson: NativePointer) => {
    const castToJsonFunc = new NativeFunction(castToJson, "pointer", [
        "pointer",
        "pointer",
    ]);
    const callback = new NativeCallback(
        (thiz, jsonOut, cborInput) => {
            castToJsonFunc(jsonOut, cborInput);
            return jsonOut;
        },
        "pointer",
        ["pointer", "pointer", "pointer"],
    );
    Interceptor.replace(address, callback);
};

// Hook Document/Fetch handlers to force enabled_ = 1
// Required for 25558+: Network.enable command doesn't set enabled_ properly
const patchEnabled = (base: NativePointer) => {
    // Document handler
    Interceptor.attach(base.add(0x13b71b0), {
        onEnter(args) {
            try {
                const obj = this.context.rcx;
                if (obj.add(0x98).readU8() != 1) {
                    obj.add(0x98).writeU8(1);
                }
            } catch(e) {}
        }
    });
    // Fetch handler
    Interceptor.attach(base.add(0x7259e60), {
        onEnter(args) {
            try {
                const obj = this.context.rcx;
                if (obj.add(0x98).readU8() != 1) {
                    obj.add(0x98).writeU8(1);
                }
            } catch(e) {}
        }
    });
};

rpc.exports = {
    install(config: HookConfig, options: HookOptions) {
        const base = getMainModule(config.Version).base;
        patchOnLoadStart(base.add(config.LoadStartHookOffset), config, options);
        patchEnabled(base);

        const cdpFilter = base.add(config.CDPFilterHookOffset);
        if (config.CastToJsonHookOffset) {
            replaceCDPFilter(cdpFilter, base.add(config.CastToJsonHookOffset));
        } else {
            // see https://github.com/evi0s/WMPFDebugger/pull/262
            patchLegacyCDPFilter(cdpFilter, (retval) => retval.readPointer());
        }
    },
};
