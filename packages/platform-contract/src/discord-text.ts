// Text that reaches Discord as message content or an embed description is read
// as markdown. A file called P1P1_0.4n_0.10mm_PETG.3mf lost its underscores and
// turned italic; a name with a `*` or a `>` did worse. Anything a person, a file
// or a quote supplied is escaped here, once, on its way into a Discord message,
// so it shows as written. Discord removes a backslash before any ASCII
// punctuation, so over-escaping costs nothing on screen.
//
// What renders markdown: a message's content, an embed's description and field
// values, a Components V2 text display. What does not: an embed's title, field
// names and footer, a button label. Escaping those would show the backslashes.
// A bare link is never escaped: a backslash inside a URL breaks it.
//
// Every Discord sender uses this; a test (every-discord-sender-escapes-what-it-interpolates)
// fails a sender that posts to Discord without it.

const PUNCT = /[\\*_~`|>\[\]()<]/g;

/** `text` as Discord shows it literally. */
export function escapeDiscord(text: string): string {
  return text
    .replace(PUNCT, "\\$&")
    .replace(/^([ \t]*)(#{1,6}|-#|[-+])(?=[ \t])/gm, (_m, lead: string, mark: string) => `${lead}${mark.replace(/./g, "\\$&")}`)
    .replace(/^([ \t]*\d+)(\.)(?=[ \t])/gm, "$1\\$2");
}
