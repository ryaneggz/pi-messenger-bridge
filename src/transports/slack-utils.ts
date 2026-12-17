const SLACK_NATIVE_TOKEN_RE =
  /<(?:@[A-Z0-9]+(?:\|[^<>]+)?|#[A-Z0-9]+(?:\|[^<>]+)?|!(?:here|channel|everyone|subteam\^[^<>]+|date\^[^<>]+)(?:\|[^<>]+)?|(?:https?:\/\/|mailto:)[^<>\s|]+(?:\|[^<>]+)?)>/g;

const PIPE_ROW_RE = /^\s*\|.+\|\s*$/;
const TABLE_SEPARATOR_RE = /^\s*\|(?:\s*:?-{1,}:?\s*\|)+\s*$/;

function convertPipeTables(text: string, lift: (value: string) => string): string {
  const lines = text.split("\n");
  const out: string[] = [];

  let i = 0;
  while (i < lines.length) {
    if (i + 1 < lines.length && PIPE_ROW_RE.test(lines[i]) && TABLE_SEPARATOR_RE.test(lines[i + 1])) {
      const tableLines = [lines[i], lines[i + 1]];
      i += 2;
      while (i < lines.length && PIPE_ROW_RE.test(lines[i])) {
        tableLines.push(lines[i]);
        i++;
      }
      out.push(lift(`\`\`\`\n${tableLines.join("\n")}\n\`\`\``));
    } else {
      out.push(lines[i]);
      i++;
    }
  }

  return out.join("\n");
}

function escapeSlackEntities(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/^&gt; /gm, "> ");
}

function formatHeading(rawHeading: string): string {
  const withoutTrailingHashes = rawHeading.replace(/\s+#+\s*$/, "").trim();
  return withoutTrailingHashes
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, "$1")
    .replace(/(?<!\w)__(?=\S)([^\n_]*?\S)__(?!\w)/g, "$1");
}

export function formatForSlack(text: string): string {
  if (!text) return text;

  let prefix = "\x00SLK";
  while (text.includes(prefix)) {
    prefix += "Z";
  }

  const placeholders: string[] = [];
  const lift = (value: string): string => {
    const idx = placeholders.push(value) - 1;
    return `${prefix}${idx}\x00`;
  };

  let result = text;

  result = result.replace(/```([^\n`]*\r?\n)?([\s\S]*?)```/g, (_, header, body) => {
    if (header !== undefined) {
      return lift(`\`\`\`\n${body}\`\`\``);
    }
    return lift(`\`\`\`${body}\`\`\``);
  });

  result = result.replace(/`([^`\n]+)`/g, (match) => lift(match));

  result = convertPipeTables(result, lift);

  result = result.replace(SLACK_NATIVE_TOKEN_RE, (match) => lift(match));

  result = escapeSlackEntities(result);

  result = result.replace(
    /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)(?:[^\s()]|\([^\s()]*\))+)\)/g,
    (_, label, url) => lift(`<${url}|${label}>`),
  );

  result = result.replace(/^#{1,6}\s+(.+)$/gm, (match, content) => {
    const heading = formatHeading(content);
    if (!heading) return match;
    return lift(`*${heading}*`);
  });

  result = result.replace(/(?<!\*)\*\*\*(?=\S)([^\n*]*?\S)\*\*\*(?!\*)/g, (_, content) =>
    lift(`_*${content}*_`),
  );

  result = result.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, (_, content) => lift(`*${content}*`));
  result = result.replace(/(?<!\w)__(?=\S)([^\n_]*?\S)__(?!\w)/g, (_, content) =>
    lift(`*${content}*`),
  );

  result = result.replace(/(?<!\*)\*(?![\s*])([^\n*]*?\S)\*(?!\*)/g, "_$1_");

  result = result.replace(/(?<!~)~~(?=\S)([^\n]*?\S)~~(?!~)/g, "~$1~");

  const placeholderRe = new RegExp(`${prefix}(\\d+)\x00`, "g");
  for (let pass = 0; pass <= placeholders.length && placeholderRe.test(result); pass++) {
    placeholderRe.lastIndex = 0;
    result = result.replace(placeholderRe, (match, idx) => placeholders[Number(idx)] ?? match);
  }

  return result;
}
