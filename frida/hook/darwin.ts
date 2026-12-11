// macOS arm64 (AAPCS64)
import { HookConfig, HookOptions } from "./common/config";
import { patchOnLoadStart } from "./common/loadstart";
import { patchLegacyCDPFilter } from "./common/cdpfilter";

// darwin arm64 (>= 270416):
//   std::string SendToClientFilter(this /*x0*/, const uint8_t* cbor /*x1*/,
//                                  size_t len /*x2*/)   // result via x8 (sret)
//   Status crdtp::json::ConvertCBORToJSON(span<uint8_t> /*x0, x1*/,
//                                         std::string* /*x2*/)
// Rewrite the filter as: *x8 = std::string(); ConvertCBORToJSON(x1, x2, x8)
// NativeCallback cannot see x8, so this has to be done in raw asm.
const replaceCDPFilter = (address: NativePointer, cborToJson: NativePointer) => {
    if (Process.arch !== "arm64") {
        throw new Error(
            `CBORToJSONOffset is only supported on arm64, got ${Process.arch}`,
        );
    }
    // putBlImm() returns nothing in the JS API, check range up front
    const distance = cborToJson.sub(address).toInt32();
    if (Math.abs(distance) >= 0x8000000) {
        throw new Error("ConvertCBORToJSON is out of BL range");
    }
    Memory.patchCode(address, 64, (code) => {
        const writer = new Arm64Writer(code, { pc: address });
        writer.putPushRegReg("x29", "x30");
        writer.putMovRegReg("x29", "sp");
        // JSONEncoder appends to the output, so init it as an empty
        // libc++ short string (all 24 bytes zero)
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
    send("[patch] CDP filter patched (sret thunk)");
};

rpc.exports = {
    install(config: HookConfig, options: HookOptions) {
        // the win32 / linux replacement relies on the result pointer being
        // an argument, which is not the case on arm64 (x8)
        if (config.CastToJsonHookOffset) {
            throw new Error("CastToJsonHookOffset is not supported on darwin");
        }

        const base = Process.getModuleByName("WeChatAppEx Framework").base;
        patchOnLoadStart(base.add(config.LoadStartHookOffset), config, options);

        const cdpFilter = base.add(config.CDPFilterHookOffset);
        if (config.CBORToJSONOffset) {
            replaceCDPFilter(cdpFilter, base.add(config.CBORToJSONOffset));
        } else {
            patchLegacyCDPFilter(cdpFilter);
        }
    },
};
