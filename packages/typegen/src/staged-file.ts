import type { FileHandle } from 'node:fs/promises';

export async function writeAndCloseStagedFile(
  handle: FileHandle,
  combinedErrorMessage: string,
  write: () => Promise<void>,
): Promise<void> {
  const errors: unknown[] = [];
  try {
    await write();
  } catch (error) {
    errors.push(error);
  }
  try {
    await handle.close();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, combinedErrorMessage, { cause: errors[0] });
  }
}
