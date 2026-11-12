import { writeSync } from "node:fs";

// Synchronous writes keep our lines in order with the output of the commands
// we run, which write straight to the same descriptors.
function write(fd: number, text: string): void {
  let data = Buffer.from(text);
  while (data.length > 0) {
    try {
      data = data.subarray(writeSync(fd, data));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") continue;
      if (code === "EPIPE") return;
      throw error;
    }
  }
}

/** A plain line on stdout. */
export const say = (text = ""): void => write(1, `${text}\n`);
/** Text on stdout with no newline, for a question. */
export const ask = (text: string): void => write(1, text);
/** A plain line on stderr. */
export const complain = (text: string): void => write(2, `${text}\n`);

export const log = (text: string): void => say(`\x1b[1m==>\x1b[0m ${text}`);
export const skip = (text: string): void => say(`    skip: ${text}`);
export const warn = (text: string): void => complain(`\x1b[33m    warn:\x1b[0m ${text}`);
export const fail = (text: string): void => complain(`\x1b[31merror:\x1b[0m ${text}`);
