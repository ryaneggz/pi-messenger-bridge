import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatForSlack } from "./slack-utils.js";

describe("formatForSlack", () => {
  it("returns empty string unchanged", () => {
    expect(formatForSlack("")).toBe("");
  });

  it("returns plain text unchanged", () => {
    expect(formatForSlack("hello world 123")).toBe("hello world 123");
  });

  describe("code protection", () => {
    it("strips language tag from fenced code blocks", () => {
      expect(formatForSlack("```ts\nconst x = 1;\n```")).toBe("```\nconst x = 1;\n```");
    });

    it("preserves fenced code blocks without language tags", () => {
      expect(formatForSlack("```\nconst x = 1;\n```")).toBe("```\nconst x = 1;\n```");
    });

    it("does not transform markdown or escape entities inside fenced code blocks", () => {
      const input = "```html\n<div class=\"a\">**bold** & *italic*</div>\n```";
      expect(formatForSlack(input)).toBe("```\n<div class=\"a\">**bold** & *italic*</div>\n```");
    });

    it("does not transform markdown or escape entities inside inline code", () => {
      expect(formatForSlack("use `**not bold**` and `<tag>` & `a & b`")).toBe(
        "use `**not bold**` and `<tag>` &amp; `a & b`",
      );
    });
  });

  describe("GFM pipe tables", () => {
    it("wraps pipe tables in fenced code blocks", () => {
      const table = [
        "| Name | Value |",
        "| --- | --- |",
        "| foo | bar |",
        "| baz | qux |",
      ].join("\n");
      expect(formatForSlack(table)).toBe(`\`\`\`\n${table}\n\`\`\``);
    });

    it("handles alignment colons in table separator rows", () => {
      const table = [
        "| Left | Center | Right |",
        "| :--- | :---: | ---: |",
        "| a & b | **c** | <d> |",
      ].join("\n");
      expect(formatForSlack(table)).toBe(`\`\`\`\n${table}\n\`\`\``);
    });

    it("preserves surrounding markdown outside the table", () => {
      const input = [
        "## Summary",
        "| A | B |",
        "| --- | --- |",
        "| 1 | 2 |",
        "Done **now**.",
      ].join("\n");
      expect(formatForSlack(input)).toBe(
        ["*Summary*", "```", "| A | B |", "| --- | --- |", "| 1 | 2 |", "```", "Done *now*."].join(
          "\n",
        ),
      );
    });
  });

  describe("Slack native tokens and HTML entity escaping", () => {
    it("preserves Slack native mentions, channels, specials, and links", () => {
      const input = [
        "Hi <@U12345>, check <#C123> and <#C456|general>.",
        "Notify <!here>, <!channel>, <!everyone>, and <!subteam^S123|@devs>.",
        "Visit <https://example.com> or <https://example.com/a?x=1&y=2|site> or <mailto:a@b.com>.",
      ].join("\n");
      expect(formatForSlack(input)).toBe(input);
    });

    it("escapes bare &, <, and > outside code and native tokens", () => {
      expect(formatForSlack("a < b && c > d")).toBe("a &lt; b &amp;&amp; c &gt; d");
      expect(formatForSlack("<div>text</div>")).toBe("&lt;div&gt;text&lt;/div&gt;");
    });

    it("preserves line-leading blockquote markers while escaping inline >", () => {
      const input = "> quoted line\n> a > b & c < d\nnormal > line";
      expect(formatForSlack(input)).toBe(
        "> quoted line\n> a &gt; b &amp; c &lt; d\nnormal &gt; line",
      );
    });
  });

  describe("markdown conversion", () => {
    it("converts markdown links to Slack mrkdwn links", () => {
      expect(formatForSlack("See [docs](https://example.com/foo_bar?a=1&b=2)")).toBe(
        "See <https://example.com/foo_bar?a=1&amp;b=2|docs>",
      );
      expect(formatForSlack("Email [us](mailto:ops@example.com)")).toBe(
        "Email <mailto:ops@example.com|us>",
      );
      expect(formatForSlack("Wiki [item](https://en.wikipedia.org/wiki/Foo_(bar))")).toBe(
        "Wiki <https://en.wikipedia.org/wiki/Foo_(bar)|item>",
      );
    });

    it("converts headings to bold without double-wrapping", () => {
      expect(formatForSlack("# Title")).toBe("*Title*");
      expect(formatForSlack("### Section ###")).toBe("*Section*");
      expect(formatForSlack("## **Already Bold**")).toBe("*Already Bold*");
      expect(formatForSlack("#### __Underlined Bold__")).toBe("*Underlined Bold*");
    });

    it("converts **bold** and __bold__ to *bold* without re-matching as italic", () => {
      expect(formatForSlack("**bold** and __also bold__")).toBe("*bold* and *also bold*");
    });

    it("converts *italic* to _italic_ without mangling lists, math, or snake_case", () => {
      expect(formatForSlack("*italic* text")).toBe("_italic_ text");
      expect(formatForSlack("**bold** *italic*")).toBe("*bold* _italic_");
      expect(formatForSlack("***bold italic***")).toBe("_*bold italic*_");
      expect(formatForSlack("* item one\n* item two")).toBe("* item one\n* item two");
      expect(formatForSlack("* item with *emphasis*")).toBe("* item with _emphasis_");
      expect(formatForSlack("2 * 3 * 4")).toBe("2 * 3 * 4");
      expect(formatForSlack("_already italic_ and foo_bar_baz")).toBe(
        "_already italic_ and foo_bar_baz",
      );
      expect(formatForSlack("*not\nmultiline*")).toBe("*not\nmultiline*");
    });

    it("converts ~~strikethrough~~ to ~strikethrough~", () => {
      expect(formatForSlack("~~old~~ new")).toBe("~old~ new");
    });
  });

  describe("challenge-auth admin strings and sentinel safety", () => {
    it("passes challenge-auth admin replies through intact", () => {
      const replies = [
        "✅ Channel C123 enabled (mode: mentions)",
        "❌ Channel C123 disabled",
        "• C123: ✅ (all)\n• C456: ❌ (mentions)",
        "Trusted users (1):\nU123 (slack)",
        "🔧 Tool calls hidden in remote messages",
      ];
      for (const reply of replies) {
        expect(formatForSlack(reply)).toBe(reply);
      }
    });

    it("does not leak sentinels when input contains NUL bytes or placeholder-like strings", () => {
      const input = "before \x00SLK0\x00 **bold** `code` \x00SLKZ0\x00 after";
      expect(formatForSlack(input)).toBe("before \x00SLK0\x00 *bold* `code` \x00SLKZ0\x00 after");
    });
  });

  describe("property tests", () => {
    it("never throws on arbitrary strings", () => {
      fc.assert(
        fc.property(fc.string(), (text) => {
          expect(typeof formatForSlack(text)).toBe("string");
        }),
      );
    });

    it("never leaks internal placeholder sentinels", () => {
      fc.assert(
        fc.property(fc.string(), (text) => {
          const out = formatForSlack(text);
          if (!text.includes("\x00SLK")) {
            expect(out).not.toContain("\x00SLK");
          }
        }),
      );
    });

    it("passes plain alphanumeric text through unchanged", () => {
      const plainAlnum = fc.stringMatching(/^[A-Za-z0-9 .,!?-]*$/);
      fc.assert(
        fc.property(plainAlnum, (text) => {
          expect(formatForSlack(text)).toBe(text);
        }),
      );
    });
  });
});
