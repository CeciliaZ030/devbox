/** A failure with a message for the user. main prints `error: <message>`. */
export class Fail extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message);
  }
}

/**
 * Leave with a status and no message of our own: a command we ran already
 * said what went wrong, and its status is the one the caller should see.
 */
export class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

export function die(message: string): never {
  throw new Fail(message);
}
