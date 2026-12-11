// follow a chain of `*(ptr + offset)` dereferences
export const readPointerChain = (base: NativePointer, offsets: number[]) =>
    offsets.reduce((pointer, offset) => pointer.add(offset).readPointer(), base);

// libc++ std::string (arm64 / x86_64): { data, size, cap } when long,
// 23 inline bytes + size byte when short; long flag is the top bit of byte 23
export const readStdString = (stringPtr: NativePointer) => {
    if (stringPtr.add(23).readS8() < 0) {
        return stringPtr
            .readPointer()
            .readUtf8String(stringPtr.add(8).readU64().toNumber());
    }
    return stringPtr.readUtf8String(stringPtr.add(23).readU8());
};

// replace a libc++ std::string with a short one
export const writeStdStringShort = (stringPtr: NativePointer, value: string) => {
    if (value.length > 22) {
        throw new Error(`string too long for short representation: ${value}`);
    }
    // a previous long buffer (if any) is intentionally leaked
    stringPtr.writeByteArray(new Array(24).fill(0));
    stringPtr.writeUtf8String(value);
    stringPtr.add(23).writeU8(value.length);
};

// overwrite a libc++ std::string in place, the value must fit its current buffer
export const writeStdString = (stringPtr: NativePointer, value: string) => {
    if (stringPtr.add(23).readS8() < 0) {
        // long representation: { data pointer, length, capacity | high bit }.
        stringPtr.readPointer().writeUtf8String(value);
        stringPtr.add(8).writeU64(value.length);
    } else {
        // short representation: 23 inline bytes followed by a one-byte length.
        stringPtr.writeUtf8String(value);
        stringPtr.add(23).writeU8(value.length);
    }
};
