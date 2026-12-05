import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

// Non-blocking so a FIFO without a writer is refused instead of hanging the
// open. Windows has no such flag and no FIFOs at a plain path.
const nonBlocking: unknown = Reflect.get(constants, "O_NONBLOCK");
const OPEN_FLAGS =
  constants.O_RDONLY | (typeof nonBlocking === "number" ? nonBlocking : 0);

/**
 * Read a regular file of at most `maxBytes`. The limit holds even if the
 * file grows while it is read.
 */
export function readBoundedRegularFile(
  path: string,
  label: string,
  maxBytes: number,
): Buffer {
  const descriptor = openSync(path, OPEN_FLAGS);
  try {
    if (!fstatSync(descriptor).isFile())
      throw new Error(`${label} must be a regular file`);
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(
        descriptor,
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (read === 0) break;
      length += read;
    }
    if (length > maxBytes)
      throw new Error(
        `${label} exceeds the ${String(maxBytes / (1024 * 1024))} MiB limit`,
      );
    return buffer.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
}
