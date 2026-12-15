'use strict';

// Message patch behaviour not covered by the UTS suite (uts/rest/unit/types/message_apply_patch,
// uts/rest/unit/types/message_patch_types, uts/rest/unit/channel/patch_message and
// uts/realtime/unit/channels/channel_patch_message): validation of an operation before it is sent,
// and details of applyPatch specific to ably-js.
define(['chai', 'ably'], function (chai, Ably) {
  const { expect } = chai;
  const Message = Ably.Message;

  function decode(values) {
    return Message.fromEncoded({ serial: 's1', timestamp: 1, ...values });
  }

  function decodePatch(patches, extra = {}) {
    return decode({ action: 6, version: { serial: 'v2', timestamp: 2 }, patches, ...extra });
  }

  function expectError(fn, message) {
    try {
      fn();
    } catch (err) {
      expect(err.code).to.equal(40013);
      expect(err.statusCode).to.equal(400);
      expect(err.message).to.contain(message);
      return;
    }
    expect.fail('expected an error');
  }

  describe('Message.applyPatch', function () {
    it('shares the parts of the message that the patch does not change', async function () {
      const message = await decode({
        data: JSON.stringify({ a: { text: 'x' }, b: { unchanged: true } }),
        encoding: 'json',
      });
      const patch = await decodePatch({ data: [{ op: 'append', path: '/a/text', data: 'y' }] });

      const patched = Message.applyPatch(message, patch);

      expect(patched.data.a).to.not.equal(message.data.a);
      expect(patched.data.b).to.equal(message.data.b);
    });

    it('patches JSON kept outside a message, removing members and elements', async function () {
      const patch = await decodePatch({
        data: [
          { op: 'remove', path: '/a/1' },
          { op: 'remove', path: '/b' },
        ],
      });
      const json = '{"a":[1,2,3],"b":2,"c":3}';
      expect(JSON.parse(Message.applyPatch({ serial: patch.serial, data: json }, patch).data)).to.deep.equal({
        a: [1, 3],
        c: 3,
      });
    });

    it('names the rejected operation in the error', async function () {
      const message = await decode({ data: '{"a":"x"}', encoding: 'json' });
      const patch = await decodePatch({
        data: [
          { op: 'append', path: '/a', data: 'y' },
          { op: 'append', path: '/missing', data: 'y' },
        ],
      });

      expectError(
        () => Message.applyPatch(message, patch),
        'unable to apply data patch operation 1 (append at "/missing"): path "/missing" does not exist',
      );
    });

    it('rejects a set whose data is missing or is not valid JSON', async function () {
      const cases = [
        [{ op: 'set', path: '/a', data: '{bad', encoding: 'json' }, 'data that is not valid JSON'],
        [{ op: 'set', path: '/a', data: { x: 1 }, encoding: 'json' }, 'requires data that is JSON text'],
        [{ op: 'set', path: '/a' }, 'a set patch operation requires data'],
      ];
      for (const [op, error] of cases) {
        // both decoded JSON data and JSON text
        for (const message of [
          await decode({ data: '{"a":1}', encoding: 'json' }),
          await decode({ data: '{"a":1}' }),
        ]) {
          const patch = await decodePatch({ data: [op] });
          expectError(() => Message.applyPatch(message, patch), error);
        }
      }
    });
  });

  describe('sending a message.patch', function () {
    async function encodeOp(op) {
      const msg = Message.fromValues({ serial: 's1', action: 'message.patch', patches: { data: [op] } });
      return (await msg.encode({})).patches.data[0];
    }

    it('rejects sending an operation that cannot be sent', async function () {
      const cases = [
        { op: 'set', path: '/c', data: Buffer.from([1, 2]) },
        { op: 'set', path: '/c', data: 'AQI=', encoding: 'base64' },
        { op: 'set', path: '/c', data: 'hi', encoding: 'utf-8' },
        { op: 'set', path: '/c' },
        { op: 'append', path: '/c', data: Buffer.from([1]) },
        { op: 'append', path: '/c', data: 1 },
        { op: 'append', path: '/c' },
        { op: 'append', path: '/c', data: '"x"', encoding: 'json' },
        { op: 'remove', path: '/c', data: 'x' },
        { op: 'remove', path: '/c', encoding: 'json' },
        { op: 'move', path: '/c' },
      ];
      for (const op of cases) {
        try {
          await encodeOp(op);
          expect.fail('expected an error for ' + JSON.stringify(op));
        } catch (err) {
          expect(err.code).to.equal(40013, JSON.stringify(op));
          expect(err.statusCode).to.equal(400);
        }
      }
    });

    it('rejects sending a set value that JSON cannot hold', async function () {
      for (const data of [BigInt(1), () => {}]) {
        try {
          await encodeOp({ op: 'set', path: '/a', data });
          expect.fail('expected an error');
        } catch (err) {
          expect(err.code).to.equal(40013);
        }
      }
    });

    it('rejects sending again a received operation that cannot be sent', async function () {
      const patch = await decodePatch({ data: [{ op: 'set', path: '/c', data: 'AQI=', encoding: 'base64' }] });
      try {
        await encodeOp(patch.patches.data[0]);
        expect.fail('expected an error');
      } catch (err) {
        expect(err.code).to.equal(40013);
      }
    });

    it('sends JSON text with encoding json as it is, and a remove with null data without it', async function () {
      expect(await encodeOp({ op: 'set', path: '/a', data: '[1]', encoding: 'json' })).to.deep.equal({
        op: 'set',
        path: '/a',
        data: '[1]',
        encoding: 'json',
      });
      expect(await encodeOp({ op: 'remove', path: '/a', data: null })).to.deep.equal({ op: 'remove', path: '/a' });
    });
  });

  // The SDKs layered on Pub/Sub depend only on @ably/pubsub-core, so it exports applyPatch as a
  // function, and Message.applyPatch calls it. The core has no platform layer, so it handles binary
  // data itself, and must return the type each platform decodes binary data as.
  describe('applyMessagePatch from @ably/pubsub-core', function () {
    const { applyMessagePatch, ErrorInfo } = require('@ably/pubsub-core');

    function appendPatch(data) {
      return { action: 'message.patch', serial: 's1', patches: { data: [{ op: 'append', data }] } };
    }

    it('patches a message as Message.applyPatch does', async function () {
      const message = await decode({ data: '{"a":"x"}', encoding: 'json' });
      const patch = await decodePatch({ data: [{ op: 'append', path: '/a', data: 'y' }] });

      expect(applyMessagePatch(message, patch)).to.deep.equal(Message.applyPatch(message, patch));
    });

    it("throws the core's ErrorInfo", function () {
      try {
        applyMessagePatch({ serial: 's1', data: 1 }, { action: 'message.update', serial: 's1' });
        expect.fail('expected an error');
      } catch (err) {
        expect(err).to.be.an.instanceof(ErrorInfo);
        expect(err.code).to.equal(40000);
      }
    });

    it('appends binary to a Buffer as a Buffer, as the Node.js client decodes binary', function () {
      const patched = applyMessagePatch({ serial: 's1', data: Buffer.from([1, 2]) }, appendPatch(new Uint8Array([3])));
      expect(Buffer.isBuffer(patched.data)).to.equal(true);
      expect(patched.data).to.deep.equal(Buffer.from([1, 2, 3]));
    });

    it('appends binary to an ArrayBuffer as an ArrayBuffer, as the browser client decodes binary', function () {
      const data = new Uint8Array([1, 2]).buffer;
      const appended = new Uint8Array([9, 3, 9]).subarray(1, 2);
      const patched = applyMessagePatch({ serial: 's1', data }, appendPatch(appended));
      expect(patched.data).to.be.an.instanceof(ArrayBuffer);
      expect(Array.from(new Uint8Array(patched.data))).to.deep.equal([1, 2, 3]);
    });
  });
});
