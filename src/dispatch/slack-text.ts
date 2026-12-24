/** What Slack writes for an address (`<url>` or `<url|label>`; not `<@…>`, `<#…>`, `<!…>`), or for one of `&`, `<`, `>`. */
const WRITTEN = /<([a-z][a-z0-9+.-]*:[^<>|]*)(?:\|([^<>]*))?>|&(?:amp|lt|gt);/giu;
const ESCAPE = /&(amp|lt|gt);/gu;
const CHARACTER: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">" };
/** What Slack puts before an address that has none. */
const ADDED_SCHEME = /^(?:mailto|tel):/u;

const unescaped = (text: string): string =>
  text.replace(ESCAPE, (_escape, name: string) => String(CHARACTER[name]));

/**
 * A message's `text` as the person typed it: Slack escapes `&`, `<` and `>`, and turns an address into a link, and the core
 * reads a reply without a model, so a payee "Smith & Co" would be paid as "Smith &amp; Co". One pass over the text: what
 * it decodes is never decoded again, so a typed "&amp;" stays. Call it once, last, after everything that reads Slack's own marks.
 */
export const asTyped = (text: string): string =>
  text.replace(WRITTEN, (written, address?: string, label?: string) =>
    unescaped(label ?? address?.replace(ADDED_SCHEME, "") ?? written),
  );
