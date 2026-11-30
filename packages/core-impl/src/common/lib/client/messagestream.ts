import * as API from '@ably/pubsub-core/api';
import ErrorInfo from '../types/errorinfo';
import Message from '../types/message';
import Logger from '../util/logger';
import Platform from '../../platform';
import type RealtimeChannel from './realtimechannel';

type MutationAction = 'message.update' | 'message.delete' | 'message.append';

/** A MessageOperation with the version.sequence the stream numbers a write with. */
export type SequencedOperation = API.MessageOperation & { sequence?: number };

/**
 * The fields of the stored message that the stream's writes change, as the
 * server holds them once every write the producer made has applied. A repair
 * publishes them as one update.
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
  /** The content the stored message holds once this write and every one before it has applied. */
  after: StreamContent;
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
  resolve: (result: API.MessageStreamResult) => void;
  reject: (err: ErrorInfo) => void;
}

/**
 * How many times a repair is sent. Realtime refuses a repair with 40901 when its
 * sequence skips past the message's, as it does when the stream was adopted from
 * a sequence the message hasn't reached. The stream then sends the repair again,
 * from the stored sequence the 40901 reports. Realtime acknowledges a repair
 * whose sequence the message has already reached without applying it, so a
 * repair applies only when the stream's stored sequence matches the message's.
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
  const sequence = Number(err.detail?.sequence);
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : undefined;
}

function isEphemeral(message: API.Message): boolean {
  return !!message.extras?.ephemeral;
}

function isNil(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

/**
 * Writes the updates, deletes and appends to one message, numbering each with
 * version.sequence (see AITDR-040 and AITDR-043). Realtime applies a
 * sequenced write only if its sequence is exactly one more than the stored
 * sequence, so a write that fails makes every later one fail too, and realtime
 * never applies one out of order or twice.
 *
 * Writes are sent as they're made and never awaited one by one. The stream
 * keeps the content the stored message should hold. When a write fails, the
 * stream waits for the outcome of every write already sent. It then publishes
 * that content as one update, numbered from the stored sequence the outcomes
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
  /** The stored message holds every write up to this index. */
  private confirmed = 0;
  /** The content the stored message holds with every write up to confirmed, which message returns. */
  private applied: StreamContent;
  /** The sequence the stored message has with that content. */
  private appliedSequence: number;
  /**
   * Writes sent and not yet processed, in the order they were sent. The stream processes a write's
   * outcome only once it has processed every write before it, so a later outcome never confirms an
   * earlier write that hasn't settled. The stream sends a repair outside the queue.
   */
  private queue: Sent[] = [];
  /** Writes made while a repair is needed or under way, sent after it. */
  private held: Write[] = [];
  private repairNeeded = false;
  private repairing = false;
  /** The operation of the latest stored write, which a repair carries. */
  private lastOperation?: API.MessageOperation;
  /** Set once the stream deletes its message, so a repair is sent as a delete and the stream refuses more writes. */
  private deletion?: Write;
  private closing?: Promise<API.MessageStreamResult>;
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
    this.applied = { ...content };
    this.stored = sequence;
    this.sent = sequence;
    this.appliedSequence = sequence;
    this.finished = new Promise((resolve) => {
      this.finish = resolve;
    });
  }

  // only what realtime has ACKed, so the content and sequence match, and adoptMessageStream can carry on from them
  get message(): API.Message {
    return {
      serial: this.serial,
      name: this.applied.name,
      data: this.applied.data,
      extras: this.applied.extras,
      version: { sequence: this.appliedSequence },
    };
  }

  append(message: API.Message, operation?: API.MessageOperation): void {
    this.throwIfNotWritable('append');
    const ephemeral = isEphemeral(message);
    if (!ephemeral) {
      // checked before anything changes, so a refused append leaves the stream as it was
      const data = this.concat(this.content.data, message.data);
      this.patch(message);
      this.content.data = data;
    }
    this.write({ action: 'message.append', message, operation, ephemeral });
  }

  update(message: API.Message, operation?: API.MessageOperation): void {
    this.throwIfNotWritable('update');
    const ephemeral = isEphemeral(message);
    if (!ephemeral) {
      this.patch(message);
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
      this.patch(msg);
      if (!isNil(msg.data)) {
        this.content.data = msg.data;
      }
    }
    const write = this.write({ action: 'message.delete', message: msg, operation, ephemeral });
    if (!ephemeral) {
      this.deletion = write;
    }
  }

  async flush(): Promise<API.MessageStreamResult> {
    if (this.error) {
      throw this.error;
    }
    if (this.aborted) {
      throw this.abortedError();
    }
    return this.awaitConfirmed(this.issued);
  }

  // not async, so that a second call returns the first call's promise
  close(message?: API.Message, operation?: API.MessageOperation): Promise<API.MessageStreamResult> {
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

  private write(fields: Omit<Write, 'index' | 'after'>): Write {
    const write: Write = { ...fields, index: ++this.issued, after: { ...this.content } };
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
    }
    // the queue processes outcomes in the order the writes were sent, so every earlier write has applied
    if (!this.repairNeeded) {
      this.advance(write.index, write.after, sequence ?? this.appliedSequence);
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
        this.advance(write.index, write.after, this.appliedSequence);
      }
      return;
    }
    const stored = storedSequence(err);
    if (stored !== undefined) {
      this.stored = stored;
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
      // the repair carries every write made so far, so the held writes aren't sent
      const covered = this.issued;
      const content = { ...this.content };
      this.held = [];
      const sequence = this.stored + 1;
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
          continue;
        }
        this.fail(err as ErrorInfo);
        return;
      }
      if (this.isStopped()) {
        return;
      }
      this.stored = sequence;
      this.repairing = false;
      this.advance(covered, content, sequence);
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
      data: content.data,
      extras: content.extras,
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

  private advance(index: number, content: StreamContent, sequence: number): void {
    if (index <= this.confirmed) {
      return;
    }
    this.confirmed = index;
    this.applied = content;
    this.appliedSequence = sequence;
    const ready = this.waiters.filter((w) => w.index <= index);
    this.waiters = this.waiters.filter((w) => w.index > index);
    for (const waiter of ready) {
      waiter.resolve({ serial: this.serial });
    }
  }

  private awaitConfirmed(index: number): Promise<API.MessageStreamResult> {
    if (this.confirmed >= index) {
      return Promise.resolve({ serial: this.serial });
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
  private patch(message: API.Message): void {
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
          'Make every write before calling stream.close(). To write to the message again, wait for stream.close() to settle, then call channel.adoptMessageStream(stream.message).',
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
  }

  private abortedError(): ErrorInfo {
    return new ErrorInfo({
      message:
        'Stream aborted; stream.abort() ended the stream, so it refuses writes and does not confirm the ones already sent',
      code: 40000,
      statusCode: 400,
      remediation:
        'To carry on writing to the message later, end the stream with stream.close(), and call channel.adoptMessageStream(stream.message) once close() settles. A stream ended with stream.abort() can still have writes in flight, and realtime can acknowledge the first writes of a stream adopted from it without applying them.',
    });
  }
}

export default MessageStream;
