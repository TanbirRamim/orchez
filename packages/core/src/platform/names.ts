/**
 * File names that only work on some systems. A run's files should open everywhere, and on
 * Windows these names don't name the file the agent meant:
 * - device names (CON, NUL, COM1...) open the device, with any extension;
 * - a trailing dot or space is dropped, so `notes.` and `notes` are the same file;
 * - `< > " | ? *` can't be in a name at all (`:` is refused separately).
 * Returns why a single path segment is a problem, or null.
 */
export function portableNameProblem(segment: string): string | null {
  if (/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:[ .].*)?$/i.test(segment)) {
    return `"${segment}" is a reserved device name on Windows`;
  }
  if (/[. ]$/.test(segment)) return `"${segment}" ends with a dot or a space, which Windows drops`;
  if (/[<>"|?*]/.test(segment)) return `"${segment}" has a character Windows does not allow in file names`;
  return null;
}
