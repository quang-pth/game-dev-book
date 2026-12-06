// Shared helpers for the engine-book tools.

// Display width of a string in a monospace <pre>: CJK and full-width characters take 2 columns.
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦　-〿]/;
export const cols = (s) => [...s].reduce((n, ch) => n + (WIDE.test(ch) ? 2 : 1), 0);
