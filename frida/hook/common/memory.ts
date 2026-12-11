// follow a chain of `*(ptr + offset)` dereferences
export const readPointerChain = (base: NativePointer, offsets: number[]) =>
    offsets.reduce((pointer, offset) => pointer.add(offset).readPointer(), base);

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
