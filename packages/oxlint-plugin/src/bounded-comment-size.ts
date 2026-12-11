import type { Rule } from './rule.ts';

const MAX_PROSE_LINES = 3;
const MAX_JSDOC_LINES = 45;
const BANNER =
  /^(?:@generated\b|@license\b|SPDX-License-Identifier:\s*\S|Copyright\s+(?:\(c\)\s*)?(?:©\s*)?\d{4}\b)/i;
const DIRECTIVE =
  /^(?:\/?\s*@ts-(?:expect-error|ignore)|\s*(?:(?:oxlint|eslint)-(?:disable(?:-next-line|-line)?|enable|env)|prettier-ignore|@ts-(?:nocheck|check))(?:\s|$))/;

export const boundedCommentSize: Rule = {
  meta: {
    messages: {
      tooLong:
        'This comment has {{lines}} lines; keep it to {{max}} or move the detail to documentation',
    },
  },
  create: (context) => ({
    Program() {
      const { sourceCode } = context;
      const { lines: sourceLines } = sourceCode;
      type Location = ReturnType<typeof sourceCode.getAllComments>[number]['loc'];
      let run: Location | undefined;

      const report = (loc: Location, lines: number, max: number) => {
        if (lines > max) {
          context.report({ loc, messageId: 'tooLong', data: { lines, max } });
        }
      };

      for (const comment of sourceCode.getAllComments()) {
        const { loc, type, value } = comment;
        const body = (type === 'Block' ? value.replace(/^[ \t]*\*+ ?/gm, '') : value).trim();
        const ownLine =
          type === 'Line' && !sourceLines[loc.start.line - 1]?.slice(0, loc.start.column).trim();
        const banner = BANNER.test(body);

        const belongsToRun = ownLine && !DIRECTIVE.test(value) && !banner;
        if (run && (!belongsToRun || run.end.line + 1 !== loc.start.line)) {
          report(run, run.end.line - run.start.line + 1, MAX_PROSE_LINES);
          run = undefined;
        }
        if (banner) continue;
        if (belongsToRun) {
          run = { start: run?.start ?? loc.start, end: loc.end };
        } else {
          const max = type === 'Block' && value.startsWith('*') ? MAX_JSDOC_LINES : MAX_PROSE_LINES;
          report(loc, body.split(/\r\n|[\n\r\u2028\u2029]/).length, max);
        }
      }
      if (run) {
        report(run, run.end.line - run.start.line + 1, MAX_PROSE_LINES);
      }
    },
  }),
};
