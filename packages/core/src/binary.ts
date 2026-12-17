// Helpers for binary data that need no platform layer, shared by the core's runtime and the
// platforms' BufferUtils so that they agree on what binary data is and how it is joined.

/**
 * Whether a value is binary data as the SDK decodes it: a Buffer on Node.js, which is a
 * Uint8Array, and an ArrayBuffer or a view of one elsewhere.
 */
export function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

/** The bytes of binary data, as a Uint8Array over the same memory, without copying. */
export function toBytes(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  return value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/** Joins binary data into a new Uint8Array. */
export function concatBytes(parts: (ArrayBuffer | ArrayBufferView)[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    const bytes = toBytes(part);
    result.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return result;
}

/**
 * Joins binary data into the type the SDK decodes binary into on this platform, as the platform's
 * BufferUtils.concat does: a Buffer on Node.js, and an ArrayBuffer elsewhere. The core has no
 * platform layer, so it detects Node.js itself. It checks for the Node.js process rather than for a
 * global Buffer, which browser bundles sometimes polyfill.
 */
export function concatBinary(parts: (ArrayBuffer | ArrayBufferView)[]): ArrayBuffer | Uint8Array {
  const nodeProcess = (globalThis as any).process;
  const NodeBuffer = (globalThis as any).Buffer;
  if (nodeProcess?.versions?.node && NodeBuffer) {
    return NodeBuffer.concat(parts.map(toBytes));
  }
  return concatBytes(parts).buffer as ArrayBuffer;
}
