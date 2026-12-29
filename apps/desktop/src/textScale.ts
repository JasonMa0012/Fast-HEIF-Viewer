export const textScales = [80, 90, 100, 110, 120, 130, 140, 150]
export const uiScales = [75, 80, 90, 100, 110, 120, 125, 130, 140, 150]

export function uiScalePreference(value: number) {
  return uiScales.includes(value) ? value : 100
}

export function textScalePreference(value: number) {
  return textScales.includes(value) ? value : 100
}

// Use the character on international layouts and also accept unshifted
// Ctrl+= and the keypad. Consume the shortcut even at the size limits so
// WebView2 never changes the pixel ratio of a 1:1 photo.
export function textScaleShortcut(
  e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'code' | 'key'>,
  value: number,
) {
  if (!e.ctrlKey || e.altKey || e.metaKey) return
  const index = textScales.indexOf(textScalePreference(value))
  const smaller = textScales[index - 1] ?? value
  const larger = textScales[index + 1] ?? value
  if (e.key === '-') return smaller
  if (e.key === '+' || e.key === '=') return larger
  if (e.key === '0' || e.code === 'Digit0' || (e.code === 'Numpad0' && e.key !== 'Insert')) return 100
  if (e.code === 'Minus' || e.code === 'NumpadSubtract') return smaller
  if (e.code === 'Equal' || e.code === 'NumpadAdd') return larger
}
