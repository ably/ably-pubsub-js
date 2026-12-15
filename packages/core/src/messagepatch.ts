import type * as API from '../ably';
import ErrorInfo from './errorinfo';

/**
 * Applies message patches, with the same result as the server.
 *
 * A message's data arrives either decoded into JSON values, if it was published
 * with `encoding: json`, or as JSON text in a string. Operations with a path
 * follow the path through decoded values; JSON text is parsed, patched as
 * decoded values are, and written back as JSON text. An operation's JSON value
 * stays as text until it is applied.
 *
 * It lives in the core's runtime, rather than with the rest of the message code in the
 * implementation, so that the SDKs layered on Pub/Sub, which depend only on this package, can
 * apply patches too. The core has no platform layer, so it handles binary data itself: see
 * `concatBinary`.
 */

/**
 * The fields of a message that a patch reads or changes. `encoding` may be `null`, as the
 * implementation's decoded messages carry it.
 */
export interface PatchableMessage {
  serial?: string;
  data?: any;
  encoding?: string | null;
  extras?: any;
  version?: API.MessageVersion;
}

/** The fields of a `message.patch` that applying it reads. */
export interface MessagePatch {
  action?: API.MessageAction;
  serial?: string;
  patches?: API.MessagePatches;
  version?: API.MessageVersion;
}

const endOfArrayToken = '-';

// An operation of the patch that cannot be applied, whatever the reason (TM9e)
function patchError(message: string): ErrorInfo {
  return new ErrorInfo(message, 40013, 400);
}

function errInvalidPointer(path: string) {
  return patchError(
    `invalid path ${JSON.stringify(path)}; a patch operation path must be a JSON Pointer, such as /content/0/text`,
  );
}

function errPathNotFound(path: string) {
  return patchError(`path ${JSON.stringify(path)} does not exist in the message data`);
}

function errNotContainer() {
  return patchError('a patch operation with a path requires the message data to be a JSON object or array');
}

function errInvalidData() {
  return patchError('the message data is not valid JSON');
}

function errUnknownOperation(op: string) {
  return patchError(`unknown message patch operation ${JSON.stringify(op)}`);
}

/**
 * Applies a `message.patch` to the message it patches. This is `Message.applyPatch` of the Pub/Sub
 * API, which the implementation's `Message` delegates to.
 */
export function applyMessagePatch<T extends PatchableMessage>(message: T, patch: MessagePatch): T {
  if (patch.action !== 'message.patch') {
    throw new ErrorInfo(
      `unable to apply a ${patch.action} as a patch; only a message.patch can be applied`,
      40000,
      400,
    );
  }
  if (message.serial !== patch.serial) {
    throw new ErrorInfo(
      `unable to apply a patch to message ${message.serial}; the patch is for message ${patch.serial}`,
      40000,
      400,
    );
  }

  let data = message.data;
  let encoding = message.encoding;
  const ops = patch.patches?.data ?? [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    try {
      if (op.op === 'set' && op.data === undefined) {
        throw patchError('a set patch operation requires data');
      }
      if (op.op === 'set' && !op.path) {
        // replaces data and encoding, as a message.update would: a JSON value
        // is decoded, and any other encoding is kept as it is
        if (op.encoding === 'json') {
          data = parseJSONValue(op.data);
          encoding = undefined;
        } else {
          data = op.data;
          encoding = op.encoding;
        }
        continue;
      }
      if (op.encoding && op.encoding !== 'json') {
        // the SDK leaves such a value as received, so it has no value to apply
        throw patchError(`its data has the encoding ${JSON.stringify(op.encoding)}; only json is supported`);
      }
      if (op.path) {
        data = applyAtPath(data, op);
      } else {
        data = applyToWhole(data, encoding, op);
      }
    } catch (err) {
      const e = err as ErrorInfo;
      throw new ErrorInfo(
        `unable to apply data patch operation ${i} (${op.op} at ${JSON.stringify(op.path ?? '')}): ${e.message}`,
        40013,
        400,
      );
    }
  }
  const extras = applyPrivilegedOperation(
    applyUserClaimOperation(
      applyHeaderOperations(message.extras, patch.patches?.extras?.headers ?? []),
      patch.patches?.extras?.userClaim,
    ),
    patch.patches?.extras?.privileged,
  );

  // a patch changes only data, extras and version
  return Object.assign(Object.create(Object.getPrototypeOf(message)), message, {
    action: 'message.update',
    data,
    encoding,
    extras,
    version: patch.version,
  });
}

function applyToWhole(data: any, encoding: string | null | undefined, op: API.MessagePatchDataOperation): any {
  switch (op.op) {
    case 'append':
      if (op.encoding) {
        // a JSON value, which is not a string to append
        throw patchError('an append patch operation requires data that is a string or binary, not a JSON value');
      }
      if (data == null && (typeof op.data === 'string' || isBinary(op.data))) {
        // as with message.append, appending to no data gives the value
        return op.data;
      }
      if (!encoding && typeof data === 'string' && typeof op.data === 'string') {
        return data + op.data;
      }
      if (!encoding && isBinary(data) && isBinary(op.data)) {
        return concatBinary(data, op.data);
      }
      throw patchError(
        'an append patch operation without a path requires the message data and the operation data to both be strings, or both binary',
      );
    case 'remove':
      throw patchError('a remove patch operation requires a path');
    default:
      throw errUnknownOperation(op.op);
  }
}

function applyAtPath(data: any, op: API.MessagePatchDataOperation): any {
  if (isBinary(op.data)) {
    throw patchError('a patch operation with a path requires data that is not binary');
  }
  if (typeof data === 'string') {
    return applyToText(data, op);
  }
  if (isObject(data) || Array.isArray(data)) {
    return applyToValue(data, op);
  }
  throw errNotContainer();
}

function isObject(ob: unknown): ob is Record<string, unknown> {
  return Object.prototype.toString.call(ob) == '[object Object]';
}

// Binary data as the implementation's platform layers recognise it: a Node.js Buffer, which is a
// Uint8Array, or any other ArrayBuffer or view of one
function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function toBytes(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  return value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

// Appends binary data to binary data. The result is a Node.js Buffer when the message data is one,
// which is how the Node.js client decodes binary data, and otherwise an ArrayBuffer, which is how
// the browser and React Native clients decode it. Buffer is reached through globalThis, as the core
// does not depend on Node.js.
function concatBinary(data: ArrayBuffer | ArrayBufferView, appended: ArrayBuffer | ArrayBufferView): unknown {
  const NodeBuffer = (globalThis as any).Buffer;
  if (NodeBuffer && NodeBuffer.isBuffer(data)) {
    return NodeBuffer.concat([toBytes(data), toBytes(appended)]);
  }
  const a = toBytes(data);
  const b = toBytes(appended);
  const result = new Uint8Array(a.byteLength + b.byteLength);
  result.set(a, 0);
  result.set(b, a.byteLength);
  return result.buffer;
}

// A path's tokens, unescaped
function parsePath(path: string): string[] {
  if (path === '' || path[0] !== '/') {
    throw errInvalidPointer(path);
  }
  for (let i = 0; i < path.length; i++) {
    if (path[i] === '~' && path[i + 1] !== '0' && path[i + 1] !== '1') {
      throw errInvalidPointer(path);
    }
  }
  return path
    .slice(1)
    .split('/')
    .map((tok) => tok.replace(/~1/g, '/').replace(/~0/g, '~'));
}

// An array index token, which RFC 6901 restricts to decimal digits with no
// leading zeros, or -1 if it is not one
function parseIndex(tok: string): number {
  return /^(0|[1-9][0-9]*)$/.test(tok) ? Number(tok) : -1;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// Sets a property as an own data property, so a key such as __proto__ cannot
// change the object's prototype
function defineOwn(obj: object, key: string, value: unknown) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function cloneObject(obj: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    defineOwn(copy, key, obj[key]);
  }
  return copy;
}

// The JSON value an operation sets, as a decoded value
function decodedValue(op: API.MessagePatchDataOperation): unknown {
  if (op.encoding === 'json') {
    return parseJSONValue(op.data);
  }
  return op.data;
}

// A json-encoded operation value, which must be JSON text
function parseJSONValue(text: unknown): unknown {
  if (typeof text !== 'string') {
    throw patchError('a set patch operation with encoding json requires data that is JSON text');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw patchError('a set patch operation has data that is not valid JSON');
  }
}

// Applies an operation with a path to decoded JSON values, copying each object
// and array on the path, and returns the new root
function applyToValue(root: any, op: API.MessagePatchDataOperation): any {
  const path = op.path!;
  const tokens = parsePath(path);
  const last = tokens[tokens.length - 1];

  const newRoot = Array.isArray(root) ? root.slice() : cloneObject(root);
  let target: any = newRoot;
  for (const tok of tokens.slice(0, -1)) {
    let child: any;
    if (Array.isArray(target)) {
      const idx = parseIndex(tok);
      if (idx < 0 || idx >= target.length) {
        throw errPathNotFound(path);
      }
      child = target[idx];
    } else {
      if (!hasOwn(target, tok)) {
        throw errPathNotFound(path);
      }
      child = target[tok];
    }
    if (Array.isArray(child)) {
      child = child.slice();
    } else if (isObject(child)) {
      child = cloneObject(child as Record<string, unknown>);
    } else {
      throw patchError(
        `unable to apply a patch operation at path ${JSON.stringify(path)}; its parent is not an object or array`,
      );
    }
    if (Array.isArray(target)) {
      target[parseIndex(tok)] = child;
    } else {
      defineOwn(target, tok, child);
    }
    target = child;
  }

  if (Array.isArray(target)) {
    if (last === endOfArrayToken) {
      if (op.op !== 'set') {
        throw patchError(
          `unable to ${op.op} at path ${JSON.stringify(path)}; "-" can only be used to set a new array element`,
        );
      }
      target.push(decodedValue(op));
      return newRoot;
    }
    const idx = parseIndex(last);
    if (idx < 0 || idx >= target.length) {
      throw errPathNotFound(path);
    }
    switch (op.op) {
      case 'set':
        target[idx] = decodedValue(op);
        break;
      case 'append':
        target[idx] = appendString(target[idx], op, path);
        break;
      case 'remove':
        target.splice(idx, 1);
        break;
      default:
        throw errUnknownOperation(op.op);
    }
    return newRoot;
  }

  switch (op.op) {
    case 'set':
      defineOwn(target, last, decodedValue(op));
      break;
    case 'append':
      if (!hasOwn(target, last)) {
        throw errPathNotFound(path);
      }
      defineOwn(target, last, appendString(target[last], op, path));
      break;
    case 'remove':
      if (!hasOwn(target, last)) {
        throw errPathNotFound(path);
      }
      delete target[last];
      break;
    default:
      throw errUnknownOperation(op.op);
  }
  return newRoot;
}

function appendString(value: unknown, op: API.MessagePatchDataOperation, path: string): string {
  if (typeof value !== 'string') {
    throw patchError(`unable to append at path ${JSON.stringify(path)}; the value there is not a string`);
  }
  if (typeof op.data !== 'string' || op.encoding) {
    throw patchError('an append patch operation with a path requires data that is a string');
  }
  return value + op.data;
}

function applyHeaderOperations(extras: any, ops: API.MessagePatchHeaderOperation[]): any {
  if (ops.length === 0) {
    return extras;
  }
  const headers = isObject(extras?.headers) ? cloneObject(extras.headers) : {};
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    switch (op.op) {
      case 'set':
        defineOwn(headers, op.key, op.value);
        break;
      case 'remove':
        if (!hasOwn(headers, op.key)) {
          throw patchError(
            `unable to apply header patch operation ${i} (remove of ${JSON.stringify(op.key)}): the header does not exist`,
          );
        }
        delete headers[op.key];
        break;
      default:
        throw errUnknownOperation(op.op);
    }
  }
  return { ...extras, headers };
}

function applyPrivilegedOperation(extras: any, op: API.MessagePatchPrivilegedOperation | undefined): any {
  if (!op) {
    return extras;
  }
  if (op.op !== 'remove') {
    throw errUnknownOperation(op.op);
  }
  // removing missing privileged extras succeeds
  const { privileged: _, ...rest } = extras ?? {};
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function applyUserClaimOperation(extras: any, op: API.MessagePatchUserClaimOperation | undefined): any {
  if (!op) {
    return extras;
  }
  const { userClaim: _, ...rest } = extras ?? {};
  switch (op.op) {
    case 'set':
      return { ...rest, userClaim: op.value };
    case 'remove':
      // unlike a header, removing a missing claim succeeds
      return Object.keys(rest).length > 0 ? rest : undefined;
    default:
      throw errUnknownOperation(op.op);
  }
}

// Applies an operation with a path to JSON text, by applying it to the JSON
// value that the text represents and writing the result as JSON text. The
// result need not keep the text's whitespace, member order or the form of its
// numbers and strings. JSON.stringify escapes strings as Ably does.
function applyToText(doc: string, op: API.MessagePatchDataOperation): string {
  let value: unknown;
  try {
    value = JSON.parse(doc);
  } catch {
    throw errInvalidData();
  }
  if (!isObject(value) && !Array.isArray(value)) {
    throw errNotContainer();
  }
  return JSON.stringify(applyToValue(value, op));
}
