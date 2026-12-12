/**
 * Social networks publish text exactly as typed, so Markdown that a model
 * writes (`**bold**`, `# Heading`, `[label](url)`) goes live with its
 * asterisks and brackets. Every AI result passes through here before it
 * reaches a caption.
 *
 * Deliberately conservative: it removes emphasis only when the markers wrap
 * a word, so `snake_case`, `@user_name_`, `2*3*4` and `#hashtags` survive.
 */
export function toPlainText(text: string): string {
  return (
    text
      // [label](https://url) -> label https://url
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 $2')
      // **bold** and __bold__
      .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, '$1')
      .replace(/(^|[^\w])__(?=\S)([^_\n]*?\S)__(?!\w)/gm, '$1$2')
      // *italic* (not a bullet, not maths)
      .replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/gm, '$1$2')
      // _italic_
      .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/gm, '$1$2')
      // `code`
      .replace(/`([^`\n]+)`/g, '$1')
      // # Heading (a hashtag has no space after #)
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
      // * item / + item -> • item
      .replace(/^([ \t]*)[*+][ \t]+/gm, '$1• ')
  );
}
