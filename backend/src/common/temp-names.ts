/**
 * Exactly the grammar produced by `uniqueSiblingTempPath`: `.<basename>.lv-s3-<purpose>-<32 hex>.tmp`.
 * Being strict is the point: the maintenance job deletes files from user storage and listings hide them, so
 * anything that does not match character for character is a user key and is left alone and shown.
 */
const TEMP_NAME = /^\..+\.lv-s3-[a-z]+-[0-9a-f]{32}\.tmp$/;

/** True for a temporary file this server created (an in-flight or crashed upload, copy, seal or reseal). */
export function isLvS3TempName(name: string): boolean {
  // a second leading dot would mean the "basename" itself started with a dot-dot: never one of ours
  return TEMP_NAME.test(name) && !name.startsWith('..');
}
