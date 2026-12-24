interface ShortcutKey {
  ctrl?: boolean;
  escape?: boolean;
}

function toCtrlCharacter(letter: string): string {
  const normalized = letter.trim().toLowerCase();
  if (!/^[a-z]$/.test(normalized)) {
    throw new Error(`Unsupported control shortcut: ${letter}`);
  }

  return String.fromCharCode(normalized.charCodeAt(0) - 96);
}

export function isCtrlShortcut(
  input: string,
  key: ShortcutKey,
  letter: string,
): boolean {
  const normalized = letter.trim().toLowerCase();

  return (key.ctrl === true && input.toLowerCase() === normalized) ||
    input === toCtrlCharacter(normalized);
}

export function isThemeToggleShortcut(input: string, key: ShortcutKey): boolean {
  return isCtrlShortcut(input, key, 't');
}

export function isDisplayQuitShortcut(input: string, key: ShortcutKey): boolean {
  return key.escape === true || input.toLowerCase() === 'q';
}

export function isDisplaySaveShortcut(input: string, key: ShortcutKey): boolean {
  return key.ctrl !== true && input.toLowerCase() === 's';
}

export function isDisplayCopyShortcut(input: string, key: ShortcutKey): boolean {
  return key.ctrl !== true && input.toLowerCase() === 'c';
}

export function isDisplayExportShortcut(input: string, key: ShortcutKey): boolean {
  return key.ctrl !== true && input.toLowerCase() === 'e';
}
