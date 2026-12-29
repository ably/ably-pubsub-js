import * as API from '@ably/pubsub-core/api';
import ErrorInfo from '../../common/lib/types/errorinfo';
import Message, { encodePatches } from '../../common/lib/types/message';
import { applyMessagePatch } from '@ably/pubsub-core';
import Logger from '../../common/lib/util/logger';
import { isNil } from '../../common/lib/util/utils';
import Platform from '../../common/platform';
import type RealtimeChannel from '../../common/lib/client/realtimechannel';

type MutationAction = 'message.update' | 'message.delete' | 'message.append' | 'message.patch';

/** A MessageOperation with the version.sequence the stream numbers a write with. */
export type SequencedOperation = API.MessageOperation & { sequence?: number };

/**
 * The fields of the stored message that the stream's writes change, as
 * realtime holds them once every write the producer made has applied. A repair
 * publishes them as one update, or as one delete once the stream has deleted its message.
 */
export type StreamContent = Pick<API.Message, 'name' | 'data' | 'extras'>;

interface Write {
  action: MutationAction;
  message: API.Message;
  operation?: API.MessageOperation;
  /** The write's place in the order the producer made them, from 1. */
  index: number;
  /** Realtime doesn't store an ephemeral write, so the write doesn't carry a sequence and a repair doesn't include it. */
  ephemeral: boolean;
}

/** A write sent and waiting in the queue for its outcome, and for the outcomes of the writes sent before it. */
interface Sent {
  write: Write;
  /** The version.sequence the write was sent with, or undefined for an ephemeral write. */
  sequence?: number;
  settled: boolean;
  /** Why the write failed, once it has settled. */
  err?: ErrorInfo;
}

interface Waiter {
  index: number;
  resolve: () => void;
  reject: (err: ErrorInfo) => void;
}

/**
 * How many times a repair is sent. Realtime acknowledges a repair whose sequence
 * the message has already reached without applying it, so the stream numbers a
 * repair from the stored sequence the outcomes reported. When the write that
 * failed didn't report one, the stream numbers the repair one past the last
 * sequence it sent, which the message can't be past. Realtime refuses a repair
 * whose sequence skips past the message's with 40901, and the stream sends it
 * again from the stored sequence that 40901 reports.
 */
const MAX_REPAIR_ATTEMPTS = 3;

/**
 * Returns the stored sequence that a 40901 reports in error.detail.sequence, or
 * undefined for any other error. Realtime chose the code, and it isn't
 * registered in ErrorCode yet, so it's read as a plain number.
 */
function storedSequence(err: ErrorInfo): number | undefined {
  const code: number | null | undefined = err?.code;
  if (code !== 40901) {
    return undefined;
  }
  // Number('') and Number(null) are 0, so only digits count as a sequence
  const detail: unknown = err.detail?.sequence;
  if (typeof detail !== 'string' || !/^\d+$/.test(detail)) {
    return undefined;
  }
  const sequence = Number(detail);
  return Number.isSafeInteger(sequence) ? sequence : undefined;
}

// realtime treats a message as ephemeral only when extras.ephemeral is true
function isEphemeral(message: API.Message): boolean {
  return message.extras?.ephemeral === true;
}

// Returns patches as encodePatches gives them with their JSON text decoded, which is how a
// subscriber receives them (MPD4) and so the form applyPatch applies. Fails on JSON text that is
// not valid JSON, which can't be applied.
function decodeJSONValues(patches: API.MessagePatches): API.MessagePatches {
  if (!patches.data) {
    return patches;
  }
  return {
    ...patches,
    data: patches.data.map((op) => {
      if (op.encoding !== 'json') {
        return op;
      }
      const { encoding: _encoding, ...rest } = op;
      return { ...rest, data: JSON.parse(op.data) };
    }),
  };
}

/**
 * Returns the content's data in the form a repair sends it. A patch can set the
 * whole of data to a JSON value that message data can't carry: a number or
 * boolean, which the SDK refuses to encode, or null, which an update leaves
 * out and so doesn't clear. A repair sends these as JSON text, as a patch does.
 */
function repairData(data: any): Pick<API.Message, 'data' | 'encoding'> {
  if (typeof data === 'number' || typeof data === 'boolean' || data === null) {
    return { data: JSON.stringify(data), encoding: 'json' };
  }
  return { data };
}

/**
 * Writes the updates, appends, patches and delete to one message, numbering each with
 * version.sequence (see AITDR-040 and AITDR-043). Realtime applies a
 * sequenced write only if its sequence is exactly one more than the stored
 * sequence, so a write that fails makes every later one fail too, and realtime
 * never applies one out of order or twice.
 *
 * Writes are sent as they're made and never awaited one by one. The stream
 * keeps the content the stored message should hold. When a write fails, the
 * stream waits for the outcome of every write already sent. It then publishes
 * that content as one update, or as one delete once the stream has deleted its
 * message, numbered from the stored sequence the outcomes
 * reported, and sends the writes the producer made meanwhile after it.
 */
export class MessageStream implements API.MessageStream {
  readonly serial: string;
  private readonly channel: RealtimeChannel;
  private readonly logger: Logger;
  private readonly content: StreamContent;
  /** The sequence the stored message holds, as the latest outcome reported it. */
  private stored: number;
  /** The sequence the latest sequenced write was sent with. */
  private sent: number;
  /** How many writes the producer has made. */
  private issued = 0;
  /** Every write up to this index has settled, and the stored message holds the ones that aren't ephemeral. */
  private confirmed = 0;
  /**
   * Writes sent and not yet processed, in the order they were sent. The stream processes a write's
   * outcome only once it has processed every write before it, so a later outcome never confirms an
   * earlier write that hasn't settled. The stream sends a repair outside the queue.
   */
  private queue: Sent[] = [];
  /**
   * Writes made while a repair is needed or under way. A repair attempt carries the content of the
   * ones held when it starts, so those aren't sent. The stream sends the ones made while an attempt
   * is in flight after it succeeds.
   */
  private held: Write[] = [];
  private repairNeeded = false;
  private repairing = false;
  /** Set when a write failed without reporting the stored sequence, so the stream can't trust `stored`. */
  private storedUnknown = false;
  /** The operation of the latest write that isn't ephemeral, which a repair carries. */
  private lastOperation?: API.MessageOperation;
  /** Set once the stream deletes its message, so a repair is sent as a delete and the stream refuses more writes. */
  private deletion?: Write;
  private closing?: Promise<void>;
  private aborted = false;
  /** The error a repair couldn't fix, which stops the stream. */
  private error?: ErrorInfo;
  private waiters: Waiter[] = [];
  /**
   * Settles when the stream finishes: when close() settles, when abort() is called, or when the
   * stream stops on an error it can't repair. It never rejects. The server channel pool counts the
   * stream as in flight on its channel until it settles. It isn't in the public types.
   */
  readonly finished: Promise<void>;
  private finish!: () => void;

  constructor(channel: RealtimeChannel, serial: string, content: StreamContent, sequence: number) {
    this.channel = channel;
    this.logger = channel.logger;
    this.serial = serial;
    this.content = { ...content };
    this.stored = sequence;
    this.sent = sequence;
    this.finished = new Promise((resolve) => {
      this.finish = resolve;
    });
  }

  // the content and stored sequence match once flush() resolves, and until the next write
  get message(): API.Message {
    return {
      serial: this.serial,
      name: this.content.name,
      data: this.content.data,
      extras: this.content.extras,
      version: { sequence: this.stored },
    };
  }

  append(message: API.Message, operation?: API.MessageOperation): void {
    this.throwIfNotWritable('append');
    const ephemeral = isEphemeral(message);
    if (!ephemeral) {
      // checked before anything changes, so a refused append leaves the stream as it was
      const data = this.concat(this.content.data, message.data);
      this.applyFields(message);
      this.content.data = data;
    }
    this.write({ action: 'message.append', message, operation, ephemeral });
  }

  update(message: API.Message, operation?: API.MessageOperation): void {
    this.throwIfNotWritable('update');
    const ephemeral = isEphemeral(message);
    if (!ephemeral) {
      this.applyFields(message);
      if (!isNil(message.data)) {
        this.content.data = message.data;
      }
    }
    this.write({ action: 'message.update', message, operation, ephemeral });
  }

  delete(message?: API.Message, operation?: API.MessageOperation): void {
    this.throwIfNotWritable('delete');
    const msg = message ?? {};
    const ephemeral = isEphemeral(msg);
    if (!ephemeral) {
      // a delete is soft, so the deleted message keeps the content, and the delete's own fields replace the matching ones
      this.applyFields(msg);
      if (!isNil(msg.data)) {
        this.content.data = msg.data;
      }
    }
    const write = this.write({ action: 'message.delete', message: msg, operation, ephemeral });
    if (!ephemeral) {
      this.deletion = write;
    }
  }

  patch(message: API.Message, operation?: API.MessageOperation): void {
    this.throwIfNotWritable('patch');
    const ephemeral = isEphemeral(message);
    const patches = message.patches;
    let encoded: API.MessagePatches | undefined;
    try {
      // the checks patchMessage runs when it sends a patch, so a patch that can't be sent is refused when it's made
      if (patches) {
        encoded = encodePatches(patches);
      }
    } catch (err) {
      throw this.patchError(
        err,
        40000,
        'Fix the operation the error names. A set needs a string, binary or JSON value, an append needs a string or binary with no encoding, and a remove has no data. Binary data is allowed only on an operation without a path.',
      );
    }
    if (!ephemeral) {
      // checked before anything changes, so a refused patch leaves the stream as it was
      let patched: API.Message;
      try {
        // applied as a subscriber receives it, with its JSON text decoded (MPD4)
        patched = applyMessagePatch(
          { serial: this.serial, data: this.content.data, extras: this.content.extras },
          { action: 'message.patch', serial: this.serial, patches: encoded && decodeJSONValues(encoded) },
        );
      } catch (err) {
        throw this.patchError(
          err,
          40038,
          'Check the patch against stream.message, which holds the content the patch applies to. A path must lead into a JSON object or array in its data, and an append or remove needs the value at the path to exist. A header remove needs the header to be set. To replace data of another shape, call stream.update() instead.',
        );
      }
      this.content.data = patched.data;
      this.content.extras = patched.extras;
    }
    this.write({ action: 'message.patch', message, operation, ephemeral });
  }

  async flush(): Promise<void> {
    if (this.error) {
      throw this.error;
    }
    if (this.aborted) {
      throw this.abortedError();
    }
    return this.awaitConfirmed(this.issued);
  }

  // not async, so that a second call returns the first call's promise
  close(message?: API.Message, operation?: API.MessageOperation): Promise<void> {
    if (!this.closing) {
      let refused: unknown;
      try {
        if (message) {
          this.append(message, operation);
        }
      } catch (err) {
        refused = err;
      }
      Logger.logAction(this.logger, Logger.LOG_MICRO, 'MessageStream.close()', 'serial = ' + this.serial);
      // a refused final message still ends the stream, and close rejects with the refusal error once the writes before it settle
      const flushed = this.flush();
      this.closing = refused === undefined ? flushed : flushed.then(() => Promise.reject(refused));
      this.closing.then(this.finish, this.finish);
    }
    return this.closing;
  }

  abort(message?: API.Message, operation?: API.MessageOperation): void {
    if (this.aborted) {
      return;
    }
    Logger.logAction(
      this.logger,
      Logger.LOG_MINOR,
      'MessageStream.abort()',
      'serial = ' + this.serial + '; unconfirmed writes = ' + (this.issued - this.confirmed),
    );
    const stopped = !!this.error;
    this.aborted = true;
    this.finish();
    this.held = [];
    if (message) {
      this.sendAbortMessage(message, operation);
    }
    // a stream stopped by an error has rejected its waiters already
    if (!stopped) {
      this.rejectWaiters(this.abortedError());
    }
  }

  /**
   * Sends abort()'s message as an update with no sequence, so that realtime
   * applies it whatever sequence the message holds. After a failed write, the
   * stream doesn't know the message's sequence. The stream doesn't wait for the
   * outcome, and only logs a failure.
   */
  private sendAbortMessage(message: API.Message, operation?: API.MessageOperation): void {
    this.channel
      .sendUpdate(Message.fromValues({ ...message, serial: this.serial }), 'message.update', operation)
      .catch((err: ErrorInfo) => {
        Logger.logAction(
          this.logger,
          Logger.LOG_MINOR,
          'MessageStream.abort()',
          'abort message not sent; serial = ' + this.serial + '; err = ' + err,
        );
      });
  }

  private write(fields: Omit<Write, 'index'>): Write {
    // copied when the write is made, as the channel methods do, since a held write is sent later
    const write: Write = {
      ...fields,
      message: { ...fields.message },
      operation: fields.operation && { ...fields.operation },
      index: ++this.issued,
    };
    if (!write.ephemeral) {
      this.lastOperation = write.operation;
    }
    if (this.repairNeeded || this.repairing) {
      this.held.push(write);
    } else {
      this.send(write);
    }
    return write;
  }

  private send(write: Write): void {
    const sequence = write.ephemeral ? undefined : ++this.sent;
    // realtime refuses a sequence on an ephemeral write
    const operation = sequence === undefined ? write.operation : { ...write.operation, sequence };
    const sent: Sent = { write, sequence, settled: false };
    this.queue.push(sent);
    this.channel
      .sendUpdate(Message.fromValues({ ...write.message, serial: this.serial }), write.action, operation)
      .then(
        () => this.settle(sent),
        (err: ErrorInfo) => this.settle(sent, err),
      );
  }

  /**
   * Records a write's outcome, then processes the outcomes at the head of the queue. Realtime
   * returns ACKs and NACKs in the order the writes were sent, and a write that fails before it is
   * sent, such as one whose data can't be encoded, can settle ahead of the writes before it. The
   * queue holds each outcome until the writes before it have settled.
   */
  private settle(sent: Sent, err?: ErrorInfo): void {
    sent.settled = true;
    sent.err = err;
    while (this.queue.length > 0 && this.queue[0].settled) {
      const head = this.queue.shift()!;
      if (this.isStopped()) {
        continue;
      }
      if (head.err) {
        this.onNack(head.write, head.err);
      } else {
        this.onAck(head.write, head.sequence);
      }
    }
    if (!this.isStopped()) {
      this.maybeRepair();
    }
  }

  private onAck(write: Write, sequence: number | undefined): void {
    if (sequence !== undefined) {
      this.stored = sequence;
      this.storedUnknown = false;
    }
    // the queue processes outcomes in the order the writes were sent, so every earlier write has applied
    if (!this.repairNeeded) {
      this.advance(write.index);
    }
  }

  private onNack(write: Write, err: ErrorInfo): void {
    if (write.ephemeral) {
      // realtime doesn't store an ephemeral write, so a repair can't restore it
      Logger.logAction(
        this.logger,
        Logger.LOG_MINOR,
        'MessageStream.onNack()',
        'ephemeral write not sent; serial = ' + this.serial + '; err = ' + err,
      );
      if (!this.repairNeeded) {
        this.advance(write.index);
      }
      return;
    }
    const stored = storedSequence(err);
    if (stored !== undefined) {
      this.stored = stored;
      this.storedUnknown = false;
    } else {
      this.storedUnknown = true;
    }
    Logger.logAction(
      this.logger,
      Logger.LOG_MINOR,
      'MessageStream.onNack()',
      'write failed, the stream will repair the message; serial = ' + this.serial + '; err = ' + err,
    );
    this.repairNeeded = true;
  }

  /**
   * Starts a repair once no write is in flight. Until then a write still in
   * flight can apply, or report a newer stored sequence, and a repair sent
   * ahead of it could overtake it.
   */
  private maybeRepair(): void {
    if (this.repairNeeded && this.queue.length === 0 && !this.repairing) {
      void this.repair();
    }
  }

  private async repair(): Promise<void> {
    this.repairNeeded = false;
    this.repairing = true;
    for (let attempt = 1; ; attempt++) {
      // the repair carries every write made so far, so the held writes aren't sent, and the
      // ephemeral ones among them are dropped, since realtime doesn't store an ephemeral write
      const covered = this.issued;
      const content = { ...this.content };
      const dropped = this.held.filter((write) => write.ephemeral).length;
      if (dropped > 0) {
        Logger.logAction(
          this.logger,
          Logger.LOG_MINOR,
          'MessageStream.repair()',
          'ephemeral writes made during the repair not sent; serial = ' + this.serial + '; count = ' + dropped,
        );
      }
      this.held = [];
      const sequence = (this.storedUnknown ? this.sent : this.stored) + 1;
      this.sent = sequence;
      Logger.logAction(
        this.logger,
        Logger.LOG_MINOR,
        'MessageStream.repair()',
        'serial = ' + this.serial + '; sequence = ' + sequence + '; attempt = ' + attempt,
      );
      try {
        await this.channel.sendUpdate(
          this.repairMessage(content),
          this.deletion ? 'message.delete' : 'message.update',
          {
            ...this.lastOperation,
            sequence,
          },
        );
      } catch (err) {
        if (this.isStopped()) {
          return;
        }
        const stored = storedSequence(err as ErrorInfo);
        if (stored !== undefined && attempt < MAX_REPAIR_ATTEMPTS) {
          this.stored = stored;
          this.storedUnknown = false;
          continue;
        }
        this.fail(err as ErrorInfo);
        return;
      }
      if (this.isStopped()) {
        return;
      }
      this.stored = sequence;
      this.storedUnknown = false;
      this.repairing = false;
      this.advance(covered);
      const held = this.held;
      this.held = [];
      for (const write of held) {
        this.send(write);
      }
      return;
    }
  }

  // a delete repair carries the full content, since delete() applies its own fields to it
  private repairMessage(content: StreamContent): Message {
    return Message.fromValues({
      serial: this.serial,
      name: content.name,
      extras: content.extras,
      ...repairData(content.data),
    });
  }

  private fail(err: ErrorInfo): void {
    Logger.logAction(
      this.logger,
      Logger.LOG_ERROR,
      'MessageStream.fail()',
      'unable to repair message; serial = ' + this.serial + '; err = ' + err,
    );
    this.error = err;
    this.finish();
    this.repairing = false;
    this.held = [];
    this.rejectWaiters(err);
  }

  private advance(index: number): void {
    if (index <= this.confirmed) {
      return;
    }
    this.confirmed = index;
    const ready = this.waiters.filter((w) => w.index <= index);
    this.waiters = this.waiters.filter((w) => w.index > index);
    for (const waiter of ready) {
      waiter.resolve();
    }
  }

  private awaitConfirmed(index: number): Promise<void> {
    if (this.confirmed >= index) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ index, resolve, reject });
    });
  }

  private rejectWaiters(err: ErrorInfo): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      waiter.reject(err);
    }
  }

  private isStopped(): boolean {
    return this.aborted || !!this.error;
  }

  /** In realtime, ConcatData joins two strings or two binaries, and refuses anything else. */
  private concat(existing: any, appended: any): any {
    if (isNil(appended)) {
      return existing;
    }
    if (isNil(existing)) {
      return appended;
    }
    if (typeof existing === 'string' && typeof appended === 'string') {
      return existing + appended;
    }
    const bufferUtils = Platform.BufferUtils;
    if (bufferUtils.isBuffer(existing) && bufferUtils.isBuffer(appended)) {
      return bufferUtils.concat([existing, appended]);
    }
    throw new ErrorInfo({
      message:
        'Unable to append to stream; the appended data and the message data must both be strings or both be binary',
      code: 40003,
      statusCode: 400,
      remediation:
        'Append data of the same type as the message data: a string to a string, or binary to binary. To change the type, call stream.update() with the new data.',
    });
  }

  /** As realtime does, a write that sets name or extras replaces them, and one that doesn't keeps them. */
  private applyFields(message: API.Message): void {
    if (!isNil(message.name)) {
      this.content.name = message.name;
    }
    if (!isNil(message.extras)) {
      this.content.extras = message.extras;
    }
  }

  private throwIfNotWritable(method: string): void {
    if (this.error) {
      throw this.error;
    }
    if (this.aborted) {
      throw this.abortedError();
    }
    if (this.closing) {
      throw new ErrorInfo({
        message: `Unable to ${method}; the stream is closed`,
        code: 40000,
        statusCode: 400,
        remediation:
          'Make every write before calling stream.close(). To write to the message again, wait for stream.close() to resolve, then call channel.adoptMessageStream(stream.message).',
      });
    }
    if (this.deletion) {
      throw new ErrorInfo({
        message: `Unable to ${method}; the stream deleted its message`,
        code: 40000,
        statusCode: 400,
        remediation: 'Make no writes after stream.delete(). Call stream.close() to wait for the delete to apply.',
      });
    }
    // checked on every write, since setOptions can add a cipher after the stream is created
    if (this.channel.channelOptions.cipher) {
      throw new ErrorInfo({
        message: `Unable to ${method}; the channel now has a cipher, and message streams don't support encrypted channels`,
        code: 40000,
        statusCode: 400,
        remediation:
          'Remove the cipher with channel.setOptions({ cipher: undefined }) before you write to the stream again.',
      });
    }
  }

  private patchError(err: unknown, code: 40000 | 40038, remediation: string): ErrorInfo {
    return new ErrorInfo({
      message: 'Unable to patch stream; ' + ((err as Error)?.message ?? String(err)),
      code,
      statusCode: 400,
      remediation,
    });
  }

  private abortedError(): ErrorInfo {
    return new ErrorInfo({
      message:
        'Stream aborted; stream.abort() ended the stream, so it refuses writes and does not confirm the ones already sent',
      code: 40000,
      statusCode: 400,
      remediation:
        'To write to the message again, read it with channel.getMessage() and pass it to channel.adoptMessageStream(). A write sent before stream.abort() can still apply after you read the message, so read it again if its content is behind. To end a stream you want to carry on from, call stream.close() instead, and adopt from stream.message once close() resolves.',
    });
  }
}

export default MessageStream;
