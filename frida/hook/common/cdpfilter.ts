// legacy flue fallback: let the filter run, then flip its verdict
// xref: SendToClientFilter OR devtools_message_filter_applet_webview.cc
// `resolveResult` maps the raw return value to the filter result (ABI specific)
export const patchLegacyCDPFilter = (
    address: NativePointer,
    resolveResult: (retval: NativePointer) => NativePointer = (retval) => retval,
) => {
    Interceptor.attach(address, {
        onLeave(retval_) {
            const retval = resolveResult(retval_);
            if (retval.isNull()) return;
            try {
                const val = retval.add(8).readU32();
                send(`[patch] CDP filter on leave, retval+8 = ${val}`);
                if (val === 6) {
                    retval.add(8).writeU32(0x0);
                    send("[patch] CDP filter patched");
                }
            } catch (e) {
                send(`[patch] CDP filter error: ${e}`);
            }
        },
    });
};
