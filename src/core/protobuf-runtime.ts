import protobuf from 'protobufjs/minimal.js';

type BufferConstructor = { alloc(size: number): { utf8Write?: (value: string, offset: number) => number } };

/**
 * Cloudflare Workers' Buffer rejects `utf8Write(value, offset)` without a length,
 * which protobufjs uses for strings of 40 or more characters, so every OTLP span
 * export fails there. Switch protobufjs to its array writer when Buffer differs from Node.
 */
export function useCompatibleProtobufWriter(
  NodeBuffer: BufferConstructor | undefined = (globalThis as { Buffer?: BufferConstructor }).Buffer,
): boolean {
  const probe = NodeBuffer?.alloc(2);
  if (typeof probe?.utf8Write !== 'function') return false;
  try {
    probe.utf8Write('a', 1);
    return false;
  } catch {
    (protobuf.util as { Buffer: unknown }).Buffer = null;
    protobuf.configure();
    return true;
  }
}
