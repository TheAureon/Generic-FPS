/**
 * Is this a phone or tablet (a touch screen with no mouse)? Then the game
 * shows on-screen touch controls instead of capturing the mouse.
 *
 * Add ?touch=1 to the page address to force the touch controls on (handy for
 * testing on a computer), or ?touch=0 to force them off.
 */
function detectTouch(): boolean {
  try {
    const force = new URLSearchParams(location.search).get('touch');
    if (force === '1') return true;
    if (force === '0') return false;
  } catch {
    // (No address to read: carry on.)
  }
  if (typeof window === 'undefined') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const fine = window.matchMedia?.('(any-pointer: fine)').matches ?? false;
  // A touch screen as the main pointer. (A touch laptop with a mouse or
  // trackpad keeps the mouse controls.)
  return coarse && (!fine || navigator.maxTouchPoints > 0) && navigator.maxTouchPoints > 0;
}

export const IS_TOUCH = detectTouch();

if (IS_TOUCH && typeof document !== 'undefined') document.documentElement.classList.add('touch');
