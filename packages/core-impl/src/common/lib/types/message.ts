import Logger from '../util/logger';
import Platform from 'common/platform';
import {
  BaseMessage,
  encode,
  decode,
  decodeData,
  wireToJSON,
  encodeDataForWire,
  normalizeCipherOptions,
  EncodingDecodingContext,
  strMsg,
} from './basemessage';
import * as Utils from '../util/utils';
import * as API from '@ably/pubsub-core/api';

import type { IUntypedCryptoStatic } from 'common/types/ICryptoStatic';
import type { ChannelOptions } from '../../types/channel';
import type { Properties } from '../util/utils';
import type HttpChannel from '../client/httpchannel';
import type RealtimeChannel from '../client/realtimechannel';
import ErrorInfo from './errorinfo';
type Channel = HttpChannel | RealtimeChannel;

const actions: API.MessageAction[] = [
  'message.create',
  'message.update',
  'message.delete',
  'meta',
  'message.summary',
  'message.append',
  'message.patch',
];

export function stringifyAction(action: number | undefined): API.MessageAction {
  return actions[action || 0] || 'unknown';
}

export function encodeAction(action: API.MessageAction): number {
  return actions.indexOf(action || 'message.create');
}

function getMessageSize(msg: WireMessage) {
  let size = 0;
  if (msg.name) {
    size += msg.name.length;
  }
  if (msg.clientId) {
    size += msg.clientId.length;
  }
  if (msg.extras) {
    size += JSON.stringify(msg.extras).length;
  }
  if (msg.data) {
    size += Utils.dataSizeBytes(msg.data);
  }
  return size;
}

export async function fromEncoded(
  logger: Logger,
  Crypto: IUntypedCryptoStatic | null,
  encoded: Properties<WireMessage>,
  inputOptions?: API.ChannelOptions,
): Promise<Message> {
  const options = normalizeCipherOptions(Crypto, logger, inputOptions ?? null);
  const wm = WireMessage.fromValues(encoded);
  return wm.decode(options, logger);
}

export async function fromEncodedArray(
  logger: Logger,
  Crypto: IUntypedCryptoStatic | null,
  encodedArray: Array<WireMessage>,
  options?: API.ChannelOptions,
): Promise<Message[]> {
  return Promise.all(
    encodedArray.map(function (encoded) {
      return fromEncoded(logger, Crypto, encoded, options);
    }),
  );
}

// these forms of the functions are used internally when we have a channel instance
// already, so don't need to normalise channel options
export async function _fromEncoded(encoded: Properties<WireMessage>, channel: Channel): Promise<Message> {
  const wm = WireMessage.fromValues(encoded);
  return wm.decode(channel.channelOptions, channel.logger);
}

export async function _fromEncodedArray(encodedArray: Properties<WireMessage>[], channel: Channel): Promise<Message[]> {
  return Promise.all(
    encodedArray.map(function (encoded) {
      return _fromEncoded(encoded, channel);
    }),
  );
}

export async function encodeArray(messages: Array<Message>, options: ChannelOptions): Promise<Array<WireMessage>> {
  return Promise.all(messages.map((message) => message.encode(options)));
}

export const serialize = Utils.encodeBody;

// Fails an operation that cannot be sent, whatever the reason (MPD3b)
function invalidPatchOperation(index: number, reason: string): ErrorInfo {
  return new ErrorInfo(`unable to send patch data operation ${index}: ${reason}`, 40013, 400);
}

// Returns a set operation's value as JSON text
function toJSONText(index: number, value: unknown): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (e) {
    throw new ErrorInfo(
      `unable to send patch data operation ${index}: its data cannot be sent as JSON: ${e}`,
      40013,
      400,
    );
  }
  if (text === undefined) {
    throw new ErrorInfo(
      `unable to send patch data operation ${index}: its data, of type ${typeof value}, cannot be sent as JSON`,
      40013,
      400,
    );
  }
  return text;
}

// Returns a data operation in the form it is sent in, failing, so that the
// patch is not sent, for an operation that cannot be sent: a set's value is a
// string or binary, sent as it is, or any other JSON value, sent as JSON text
// with `encoding: json`; an append's value is a string or binary with no
// encoding; and a remove has no value. Only an operation without a path can
// have a binary value, which is encoded for the wire format as message data is
// (see WireMessage.toJSON). The only encoding is json.
function encodePatchDataOperation(op: API.MessagePatchDataOperation, index: number): API.MessagePatchDataOperation {
  if (op.encoding && op.encoding !== 'json') {
    throw invalidPatchOperation(index, `its encoding is ${JSON.stringify(op.encoding)}; it must be absent or json`);
  }
  const binary = Platform.BufferUtils.isBuffer(op.data);
  if (binary && (op.path || op.encoding)) {
    throw invalidPatchOperation(
      index,
      'its data is binary, which only an operation without a path or encoding can have; use a string or a JSON value',
    );
  }
  switch (op.op) {
    case 'set':
      if (op.data === undefined) {
        throw invalidPatchOperation(index, 'a set operation requires data');
      }
      if (typeof op.data === 'string' || binary) {
        return op;
      }
      return { ...op, data: toJSONText(index, op.data), encoding: 'json' };
    case 'append':
      if ((typeof op.data !== 'string' && !binary) || op.encoding) {
        throw invalidPatchOperation(
          index,
          'an append operation requires data that is a string or binary, with no encoding',
        );
      }
      return op;
    case 'remove': {
      if (op.data != null || op.encoding) {
        throw invalidPatchOperation(index, 'a remove operation has no data or encoding');
      }
      const { data: _data, encoding: _encoding, ...rest } = op;
      return rest;
    }
    default:
      throw invalidPatchOperation(index, `unknown operation ${JSON.stringify(op.op)}; use set, append or remove`);
  }
}

/** Fails if the channel has a cipher, as patches cannot be encrypted (RSL15h, RTL32g) */
export function checkPatchable(channelOptions: ChannelOptions): void {
  if (channelOptions?.cipher) {
    throw new ErrorInfo(
      'Unable to patch a message on a channel with encryption enabled; patches cannot be encrypted. Use updateMessage instead.',
      40000,
      400,
    );
  }
}

// Encodes an operation's binary value for the wire format, as binary message
// data is: MessagePack binary, or Base64 with `encoding: base64` on JSON
function patchDataOpToWire(op: API.MessagePatchDataOperation, format: Utils.Format): API.MessagePatchDataOperation {
  if (!Platform.BufferUtils.isBuffer(op.data)) {
    return op;
  }
  const { data, encoding } = encodeDataForWire(op.data, op.encoding, format);
  const { encoding: _encoding, ...rest } = op;
  return encoding ? { ...rest, data, encoding } : { ...rest, data };
}

// Returns a received data operation with its data decoded as message data is
// (MPD4). A failure is logged, and leaves the data as last decoded with the
// rest of its encoding, as for message data, so that the message is still
// decoded. The operation has a context of its own, so that its data is not the
// base payload for delta decoding.
async function decodePatchDataOperation(
  op: API.MessagePatchDataOperation,
  inputContext: EncodingDecodingContext | ChannelOptions,
  logger: Logger,
): Promise<API.MessagePatchDataOperation> {
  if (!op.encoding) {
    return op;
  }
  const context = (inputContext as EncodingDecodingContext)?.channelOptions
    ? { ...(inputContext as EncodingDecodingContext), baseEncodedPreviousPayload: undefined }
    : inputContext;
  const { data, encoding, error } = await decodeData(op.data, op.encoding, context);
  if (error) {
    Logger.logAction(logger, Logger.LOG_ERROR, 'WireMessage.decode()', Utils.inspectError(error));
  }
  const { encoding: _encoding, ...rest } = op;
  return encoding ? { ...rest, data, encoding } : { ...rest, data };
}

// Exported for MessageStream, which checks a patch when it's made rather than when it's sent
export function encodePatches(patches: API.MessagePatches): API.MessagePatches {
  if (!patches.data) {
    return patches;
  }
  return { ...patches, data: patches.data.map(encodePatchDataOperation) };
}

/* This should be called on encode()d (and encrypt()d) Messages (as it
 * assumes the data is a string or buffer) */
export function getMessagesSize(messages: WireMessage[]): number {
  let msg,
    total = 0;
  for (let i = 0; i < messages.length; i++) {
    msg = messages[i];
    total += msg.size || (msg.size = getMessageSize(msg));
  }
  return total;
}

class Message extends BaseMessage {
  name?: string;
  connectionKey?: string;
  action?: API.MessageAction;
  serial?: string;
  version?: API.MessageVersion;
  annotations?: API.MessageAnnotations;
  patches?: API.MessagePatches;

  expandFields() {
    // TM2s
    if (!this.version) {
      this.version = {};
    }

    // TM2s1
    if (!this.version.serial && this.serial) {
      this.version.serial = this.serial;
    }

    // TM2s2
    if (!this.version.timestamp && this.timestamp) {
      this.version.timestamp = this.timestamp;
    }

    if (!this.annotations) {
      // TM2u
      this.annotations = {
        summary: {},
      };
    } else if (!this.annotations.summary) {
      // TM8a
      this.annotations.summary = {};
    }
    if (this.annotations && this.annotations.summary) {
      // Ensure clipped field is set to false where not explicitly provided
      for (const [type, summaryEntry] of Object.entries(this.annotations.summary)) {
        if (type.endsWith(':distinct.v1') || type.endsWith(':unique.v1') || type.endsWith(':multiple.v1')) {
          for (const [, entry] of Object.entries(summaryEntry)) {
            // TM7c1c, TM7d1c
            if (!entry.clipped) {
              entry.clipped = false;
            }
          }
        } else if (type.endsWith(':flag.v1')) {
          // TM7c1c
          if (!(summaryEntry as API.SummaryClientIdList).clipped) {
            (summaryEntry as API.SummaryClientIdList).clipped = false;
          }
        }
      }
    }
  }

  async encode(options: ChannelOptions): Promise<WireMessage> {
    const res = Object.assign(new WireMessage(), this, {
      action: actions.indexOf(this.action || 'message.create'),
      ...(this.patches && { patches: encodePatches(this.patches) }),
    });
    return encode(res, options);
  }

  static fromValues(values: Properties<Message>): Message {
    return Object.assign(new Message(), values);
  }

  static fromValuesArray(values: Properties<Message>[]): Message[] {
    return values.map((v) => Message.fromValues(v));
  }

  toString() {
    return strMsg(this, 'Message');
  }
}

export class WireMessage extends BaseMessage {
  name?: string;
  connectionKey?: string;
  action?: number;
  serial?: string;
  version?: API.MessageVersion;
  annotations?: API.MessageAnnotations;
  patches?: API.MessagePatches;

  // Overload toJSON() to intercept JSON.stringify()
  toJSON(...args: any[]) {
    const result = wireToJSON.call(this, ...args);
    if (this.patches?.data) {
      // binary operation values are encoded as binary message data is; see wireToJSON
      const format = args.length > 0 ? Utils.Format.json : Utils.Format.msgpack;
      result.patches = { ...this.patches, data: this.patches.data.map((op) => patchDataOpToWire(op, format)) };
    }
    return result;
  }

  static fromValues(values: Properties<WireMessage>): WireMessage {
    return Object.assign(new WireMessage(), values);
  }

  static fromValuesArray(values: Properties<WireMessage>[]): WireMessage[] {
    return values.map((v) => WireMessage.fromValues(v));
  }

  // for contexts where some decoding errors need to be handled specially by the caller
  async decodeWithErr(
    inputContext: EncodingDecodingContext | ChannelOptions,
    logger: Logger,
  ): Promise<{ decoded: Message; err: ErrorInfo | undefined }> {
    const res: Message = Object.assign(new Message(), {
      ...this,
      action: stringifyAction(this.action),
    });
    if (res.patches?.data) {
      res.patches = {
        ...res.patches,
        data: await Promise.all(res.patches.data.map((op) => decodePatchDataOperation(op, inputContext, logger))),
      };
    }
    let err: ErrorInfo | undefined;
    try {
      await decode(res, inputContext);
    } catch (e) {
      Logger.logAction(logger, Logger.LOG_ERROR, 'WireMessage.decode()', Utils.inspectError(e));
      err = e as ErrorInfo;
    }
    res.expandFields();
    return { decoded: res, err: err };
  }

  async decode(inputContext: EncodingDecodingContext | ChannelOptions, logger: Logger): Promise<Message> {
    const { decoded } = await this.decodeWithErr(inputContext, logger);
    return decoded;
  }

  toString() {
    return strMsg(this, 'WireMessage');
  }
}

export default Message;
