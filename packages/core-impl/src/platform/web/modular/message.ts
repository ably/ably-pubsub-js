import * as API from '@ably/pubsub-core/api';
import { Crypto } from './crypto';
import { fromEncoded, fromEncodedArray } from '../../../common/lib/types/message';
import { applyPatch } from '../../../common/lib/types/messagepatch';
import Logger from '../../../common/lib/util/logger';

// The type assertions for the decode* functions below are due to https://github.com/ably/ably-js/issues/1421

export const decodeMessage = ((obj, options) => {
  return fromEncoded(Logger.defaultLogger, null, obj, options);
}) as typeof API.Message.fromEncoded;

export const decodeEncryptedMessage = ((obj, options) => {
  return fromEncoded(Logger.defaultLogger, Crypto, obj, options);
}) as typeof API.Message.fromEncoded;

export const decodeMessages = ((obj, options) => {
  return fromEncodedArray(Logger.defaultLogger, null, obj, options);
}) as typeof API.Message.fromEncodedArray;

export const decodeEncryptedMessages = ((obj, options) => {
  return fromEncodedArray(Logger.defaultLogger, Crypto, obj, options);
}) as typeof API.Message.fromEncodedArray;

export const applyMessagePatch = applyPatch as typeof API.Message.applyPatch;
