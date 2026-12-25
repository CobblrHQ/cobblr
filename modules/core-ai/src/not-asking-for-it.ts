// A sentence that holds a command's words and does not ask for it: "don't
// delete duplicates", "why did you move the wine to the Cellar list", "what
// happens if I delete empty shelves". The computed commands read words
// anywhere in the message, so every one of them was offered for its opposite.

const VERBS = "delete|remove|clean|clear|get|move|put|file|shift|take|pull|grab|drag|sort|split|organi[sz]e|fix|find|add";

/** "don't delete", "never move", "I do not want you to remove". */
const NEGATED = new RegExp(
  String.raw`\b(?:do\s+not|don['’]?t|never|not\s+to|stop|avoid|without)\s+(?:(?:want|need)\s+(?:you\s+)?to\s+|you\s+dare\s+|ever\s+|just\s+|yet\s+)?(?:${VERBS})(?:ing|ting)?\b`,
  "i",
);

/** A question about it, or about when it was done, which wants an answer. */
const ASKED_ABOUT = /^\s*(?:(?:hey|hi|ok|okay|so|and|but|cobb)[,\s]+)*(?:why|when|who|should|shall|did|does|is|are|was|were|have|has|would\s+it|what(?:['’]s|\s+(?:if|is|are|happens|happened|would|will|does|did)))\b/i;

export function isNotAskingForIt(message: string): boolean {
  return NEGATED.test(message) || ASKED_ABOUT.test(message);
}
