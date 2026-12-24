import { afterEach, describe, expect, it } from 'vitest';
import protobuf from 'protobufjs/minimal.js';
import { useCompatibleProtobufWriter } from '../../src/core/protobuf-runtime.js';

const util = protobuf.util as { Buffer: unknown };
const nodeBuffer = util.Buffer;

afterEach(() => {
  util.Buffer = nodeBuffer;
  protobuf.configure();
});

describe('useCompatibleProtobufWriter', () => {
  it('keeps the Buffer writer when utf8Write matches Node', () => {
    expect(useCompatibleProtobufWriter(Buffer)).toBe(false);
    expect(protobuf.Writer.create()).toBeInstanceOf(protobuf.BufferWriter);
  });

  it('switches to the array writer when utf8Write requires a length', () => {
    const workerdBuffer = {
      alloc(size: number) {
        return {
          utf8Write(value: string, offset: number, length?: number) {
            if (length === undefined) throw new RangeError('The value of "length" is out of range.');
            return Buffer.alloc(size).utf8Write(value, offset, length);
          },
        };
      },
    };

    expect(useCompatibleProtobufWriter(workerdBuffer)).toBe(true);
    expect(protobuf.Writer.create()).not.toBeInstanceOf(protobuf.BufferWriter);

    const value = 'x'.repeat(80);
    const encoded = protobuf.Writer.create().string(value).finish();
    expect(protobuf.Reader.create(encoded).string()).toBe(value);
  });

  it('does nothing without a Buffer implementation', () => {
    expect(useCompatibleProtobufWriter(undefined)).toBe(false);
  });
});
