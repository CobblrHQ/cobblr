// E-13B characters as cells on the 0.013 in. grid, 9 rows tall, top row first.
//
// SOURCE: NOT CONFIRMED. These were drawn from memory of how the characters
// look. No copy of ANSI X9.100-160 or any public drawing was consulted (web
// access was unavailable), and no font file was copied. None of them has been
// read by a MICR reader or compared with the standard.
//   0-9: the general form is recognisable; stroke weights and widths are guesses.
//   A (transit), C (on-us), D (dash), B (amount): low confidence.
// A magnetic reader needs the exact stroke widths, and magnetic toner. Do not
// turn MICR printing on for real checks until each glyph is checked against the
// standard and a bank has verified a printed sample.

export const MICR_GLYPHS_CONFIRMED = false;

export const MICR_GLYPHS: Record<string, readonly string[]> = {
  "0": [".XXXXX.", "X.....X", "X.....X", "X.....X", "X.....X", "X.....X", "X.....X", "X.....X", ".XXXXX."],
  "1": ["XX..", ".X..", ".X..", ".X..", ".X..", "XXXX", "XXXX", "XXXX", "XXXX"],
  "2": ["XXXXX", "....X", "....X", "....X", "XXXXX", "X....", "X....", "X....", "XXXXX"],
  "3": ["XXXX.", "...X.", "...X.", "...X.", "XXXXX", "...XX", "...XX", "...XX", "XXXXX"],
  "4": ["XX....", "XX....", "XX....", "XX..X.", "XX..X.", "XXXXXX", "....XX", "....XX", "....XX"],
  "5": ["XXXXX", "X....", "X....", "X....", "XXXXX", "....X", "....X", "....X", "XXXXX"],
  "6": ["XXXX..", "X..X..", "X.....", "X.....", "XXXXXX", "X....X", "X....X", "X....X", "XXXXXX"],
  "7": ["XXXXX", "X...X", "X...X", "....X", "...XX", "..XX.", "..X..", "..X..", "..X.."],
  "8": [".XXXXX.", ".X...X.", ".X...X.", ".X...X.", "XXXXXXX", "XX...XX", "XX...XX", "XX...XX", "XXXXXXX"],
  "9": ["XXXXXX", "X....X", "X....X", "X....X", "XXXXXX", "....XX", "....XX", "....XX", "....XX"],
  A: [".......", "XX...XX", "XX...XX", "XX.....", "XX.....", "XX.....", "XX...XX", "XX...XX", "......."],
  B: ["XX.....", "XX.....", "XX.....", "..XXX..", "..XXX..", "..XXX..", ".....XX", ".....XX", ".....XX"],
  C: [".......", "X.X....", "X.X....", "X.X.XXX", "X.X.XXX", "X.X.XXX", "X.X....", "X.X....", "......."],
  D: [".......", ".......", ".......", "XX.XX.X", "XX.XX.X", "XX.XX.X", ".......", ".......", "......."],
};
