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
      expect(err.code).to.equal(40038);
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

    it('appends binary to binary data, keeping the type the platform decodes binary into', async function () {
      const message = await decode({ data: 'AQI=', encoding: 'base64' });
      const tail = (await decode({ data: 'Aw==', encoding: 'base64' })).data;
      const patch = await decodePatch({ data: [] });
      patch.patches.data.push({ op: 'append', data: tail });

      const patched = Message.applyPatch(message, patch);

      expect(patched.data.constructor).to.equal(message.data.constructor);
      expect(Array.from(new Uint8Array(patched.data))).to.deep.equal([1, 2, 3]);
    });

    // Binary data need not arrive in the type the platform decodes binary into, such as a Uint8Array
    // on Node.js, but the result of appending to it is always that type.
    it('appends to binary data of any type, giving the type the platform decodes binary into', async function () {
      const decoded = (await decode({ data: 'AQI=', encoding: 'base64' })).data;
      const patch = await decodePatch({ data: [] });
      patch.patches.data.push({ op: 'append', data: new Uint8Array([3]) });

      const patched = Message.applyPatch({ serial: patch.serial, data: new Uint8Array([1, 2]) }, patch);

      expect(patched.data.constructor).to.equal(decoded.constructor);
      expect(Array.from(new Uint8Array(patched.data))).to.deep.equal([1, 2, 3]);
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

    it('rejects a set whose data is missing or could not be decoded', async function () {
      const cases = [
        // invalid JSON text is left with its encoding when the patch is decoded (MPD4)
        [
          { op: 'set', path: '/a', data: '{bad', encoding: 'json' },
          'has the encoding "json", which could not be decoded',
        ],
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
          expect(err.code).to.equal(40000, JSON.stringify(op));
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
        expect(err.code).to.equal(40000);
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
});
