// Linux x86_64 (System V ABI) & arm64 (AAPCS64)
import { HookConfig, HookOptions } from "./common/config";
import { patchOnLoadStart } from "./common/loadstart";
import { patchLegacyCDPFilter } from "./common/cdpfilter";

// credit: @Redbeanw44602, pr #262
// Linux x86_64: the result string is returned through a hidden pointer before `this`,
// and the CBOR span is passed by value as (data, length)
const replaceCDPFilterX64 = (
    address: NativePointer,
    castToJson: NativePointer,
) => {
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

// Linux arm64 (AAPCS64):
//   std::string SendToClientFilter(this /*x0*/, const uint8_t* cbor /*x1*/,
//                                  size_t len /*x2*/)   // result via x8 (sret)
//   Status crdtp::json::ConvertCBORToJSON(span<uint8_t> /*x0, x1*/,
//                                         std::string* /*x2*/)
// Rewrite the filter as: *x8 = std::string(); ConvertCBORToJSON(x1, x2, x8)
// NativeCallback cannot see x8, so this has to be done in raw asm.
const replaceCDPFilterArm64 = (
    address: NativePointer,
    cborToJson: NativePointer,
) => {
    // putBlImm() returns nothing in the JS API, check range up front
    const distance = cborToJson.sub(address).toInt32();
    if (Math.abs(distance) >= 0x8000000) {
        throw new Error("ConvertCBORToJSON is out of BL range");
    }
    Memory.patchCode(address, 64, (code) => {
        const writer = new Arm64Writer(code, { pc: address });
        // bti c (hint #34): valid indirect-call target on BTI CPUs, NOP otherwise
        writer.putInstruction(0xd503245f);
        writer.putPushRegReg("x29", "x30");
        writer.putMovRegReg("x29", "sp");
        // JSONEncoder appends to the output, so init it as an empty
        // libc++ short string (all 24 bytes zero; Linux WeChatAppEx uses
        // Chromium's libc++ alternate string layout, same as darwin)
        writer.putStpRegRegRegOffset("xzr", "xzr", "x8", 0, "signed-offset");
        writer.putStrRegRegOffset("xzr", "x8", 16);
        writer.putMovRegReg("x0", "x1");
        writer.putMovRegReg("x1", "x2");
        writer.putMovRegReg("x2", "x8");
        writer.putBlImm(cborToJson);
        writer.putPopRegReg("x29", "x30");
        writer.putRet();
        writer.flush();
    });
    send("[patch] CDP filter patched (arm64 sret thunk)");
};

rpc.exports = {
    install(config: HookConfig, options: HookOptions) {
        const base = Process.getModuleByName("WeChatAppEx").base;
        patchOnLoadStart(base.add(config.LoadStartHookOffset), config, options);

        const cdpFilter = base.add(config.CDPFilterHookOffset);
        if (Process.arch === "arm64") {
            if (config.CBORToJSONOffset) {
                replaceCDPFilterArm64(
                    cdpFilter,
                    base.add(config.CBORToJSONOffset),
                );
            } else if (config.CastToJsonHookOffset) {
                throw new Error(
                    "CastToJsonHookOffset is not supported on linux arm64; use CBORToJSONOffset",
                );
            } else {
                patchLegacyCDPFilter(cdpFilter);
            }
        } else {
            if (config.CastToJsonHookOffset) {
                replaceCDPFilterX64(
                    cdpFilter,
                    base.add(config.CastToJsonHookOffset),
                );
            } else if (config.CBORToJSONOffset) {
                throw new Error(
                    `CBORToJSONOffset is only supported on arm64, got ${Process.arch}`,
                );
            } else {
                patchLegacyCDPFilter(cdpFilter);
            }
        }
    },
};
