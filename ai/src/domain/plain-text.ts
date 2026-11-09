/**
 * Markdown out of a model's reply, for a surface that shows text as written.
 *
 * The mobile chat renders a reply as plain pre-wrapped text, so `**GLUCONORM-500**`
 * arrives on somebody's phone with its asterisks. Measured, not assumed: 13 of
 * 27 vision replies in `npm run verify:vision` carried markdown, a prompt that
 * allowed "a brief list" notwithstanding. And under CHAT_SHARED_MEMORY the same
 * text goes on to the distiller and into the voice model's prompt, where
 * asterisks are noise the voice line then imitates.
 *
 * The prompt now asks for plain text. This is the belt to that brace: the model
 * does not always do as it is asked, and a reply is shown once.
 *
 * CONSERVATIVE ON PURPOSE. It removes the markup a model adds and leaves alone
 * anything that could be content — a label's "I.P. ------- 500 mg", a
 * "snake_case" word, an arithmetic "5 * 3". A missed asterisk is ugly; a
 * dropped digit off a medicine label is wrong.
 */

/** A bullet a person reads, rather than one markdown renders. */
const BULLET = "•";

export function plainText(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      // A line that is ONLY a rule: `---`, `***`, `___`.
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return "";
      return inline(
        line
          // `## Heading` → `Heading`.
          .replace(/^\s{0,3}#{1,6}\s+/, "")
          // `*   item`, `- item`, `+ item` → `• item`, keeping any indent.
          .replace(/^(\s*)[*+-]\s+/, `$1${BULLET} `),
      );
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function inline(line: string): string {
  return (
    line
      // [text](url) → text (url)
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)")
      // `code` → code
      .replace(/`([^`\n]+)`/g, "$1")
      // **bold** and __bold__, before single markers so `***x***` unwraps fully.
      .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1")
      .replace(/(^|[^\w])__(?=\S)(.+?)(?<=\S)__(?!\w)/g, "$1$2")
      // *italic* — only where the asterisks hug the words, so "5 * 3" stays.
      .replace(/(^|[^\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])/g, "$1$2")
  );
}
