# SDH chapter index design

The chapter index takes its hierarchy from a printed contents page. A stable chapter seal sits at the edge, the chapter number occupies a narrow gutter, and the large title carries the page. On narrow screens the number moves directly above the title and the link remains one keyboard stop. The chapter number, seal and arrows serve navigation.

The previous uniform list fit narrow screens and supported quick search. A multi-column cover grid would provide more visual variation but force longer names into smaller boxes and make sequential reading harder. The asymmetric contents page retains the single reading order and makes the book's numbering and typographic hierarchy more visible. Existing ink and paper tokens carry the identity into both themes.

For future changes, start with `.heaven/design-transfer.json` and the [shared design review method](https://github.com/fengie/heaven-toolbox/blob/c49166daa37e2040ca335664f0660417d6c8c27a/tools/app-platform/DESIGN_REVIEW.md). The index reuses each chapter's opening and seal from its public address. Title edits, search and viewport size leave that identity stable. The breakpoint only changes composition. Preserve document and tab order, long-title wrapping, a visible focus outline and a full-row link. The browser suite verifies the desktop gutter, phone stacking, focus and link size alongside chapter search and author-studio flows.

- [Grid Systems in Graphic Design, library record](https://www.midwayart.org/library/record/11588/)
- [WCAG 2.2, including reflow, keyboard focus and target size](https://www.w3.org/TR/WCAG22/)
