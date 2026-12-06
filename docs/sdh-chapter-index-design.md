# SDH chapter index design

The chapter index takes its hierarchy from a printed contents page. A stable chapter seal sits at the edge, the chapter number occupies a narrow gutter, and the large title carries the page. On narrow screens the number moves directly above the title and the link remains one keyboard stop. The chapter number, seal and arrows serve navigation.

The previous uniform list fit narrow screens and supported quick search. A multi-column cover grid would provide more visual variation but force longer names into smaller boxes and make sequential reading harder. The asymmetric contents page retains the single reading order and makes the book's numbering and typographic hierarchy more visible. Existing ink and paper tokens carry the identity into both themes.

For future changes, start with `.heaven/design-transfer.json` and the [shared design review method](https://github.com/fengie/heaven-toolbox/blob/c49166daa37e2040ca335664f0660417d6c8c27a/tools/app-platform/DESIGN_REVIEW.md). The index reuses each chapter's opening and seal from its public address. Title edits, search and viewport size leave that identity stable. The breakpoint only changes composition. Preserve document and tab order, long-title wrapping, a visible focus outline and a full-row link. The browser suite verifies the desktop gutter, phone stacking, focus and link size alongside chapter search and author-studio flows.

- [Grid Systems in Graphic Design, library record](https://www.midwayart.org/library/record/11588/)
- [WCAG 2.2, including reflow, keyboard focus and target size](https://www.w3.org/TR/WCAG22/)

## Scene navigation inside a chapter

The scene register extends the printed contents page into the reader and author preview. Opening the existing disclosure reveals ruled rows, a shared narrow gutter for the chapter’s opening mark, and a full-width target for each scene. The same markup and styles serve paper and ink themes and phone and desktop widths. Scene anchors and order come from the existing manuscript structure. Resizing, switching themes or editing the chapter title leaves them stable.

A compact grid saves height but asks readers to scan across before moving down. The ruled register makes sequence visible at both widths and removes individual card frames. A persistent margin index would expose navigation at all times and would take space away from the text on narrow displays. The native disclosure keeps this optional, with keyboard and no-script support. Follow the existing [Toolbox design review](https://github.com/fengie/heaven-toolbox/blob/c49166daa37e2040ca335664f0660417d6c8c27a/tools/app-platform/DESIGN_REVIEW.md) for new surfaces. Review repeated items at the same public address across viewport changes and preserve tab order, pointer targets and content before varying composition.

- [Nielsen Norman Group on visual hierarchy](https://www.nngroup.com/articles/visual-hierarchy-ux-definition/)
- [Nielsen Norman Group on progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/)

The reader’s top chapter controls use fixed previous, contents and next positions. The contents link remains centered at either end of the book, and every visible control has a 44-pixel minimum height. A compact line of text links preserved the same visual order but offered smaller touch targets. The fixed columns retain the printed running-navigation layout while allowing text to wrap at 320 CSS pixels. Browser tests check the centered link, touch height and keyboard order with scripting disabled.

- [W3C guidance on reflow](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html)
- [W3C enhanced target size guidance](https://www.w3.org/WAI/WCAG22/Understanding/target-size-enhanced.html)

## Chapter tools in the margin

At 62 rem and above, search and the last reading position occupy a fixed 12 rem margin next to the chapter list. The printed contents retain the full line for each title. At narrower widths the tools precede the chapters in the same DOM order. With scripts disabled the margin disappears and the contents fill the available width. The width and visible features determine the layout. Chapter identity still comes from the existing edition seed and the public address.

An inline search keeps desktop titles wider at the cost of pushing the first chapter down. A persistent floating search keeps it close during scrolling but interrupts the reading surface and can obscure keyboard focus. The ruled margin keeps the tools with the contents and avoids overlays. Browser checks compare repeat renders, widths and no-script geometry with the same chapter fixtures.

- [Eye Magazine on modular editorial layouts](https://www.eyemagazine.com/feature/article/news-cycle)
- [NN/g on testing usability alongside visual appeal](https://www.nngroup.com/articles/aesthetic-usability-effect/)

The search outcome sits in the results column, above matching chapters or in the space occupied by the chapter list when there are no matches. Keep the search field and the result column fixed as the number of matches changes. The visible count and empty state use the same live-region text. The desktop and 320-pixel browser checks compare the empty-state geometry to the unfiltered list and verify that focus stays in search.

## Chapter turns at the end of the page

Previous and next occupy fixed left and right positions from 42 rem. With one link available, it keeps its side. A narrow reader gets full-width ruled entries in reading order. Fluid tiles would use every column but move the next link as the book reaches its boundaries. The chapter address still determines the seal, and the displayed title can wrap independently. The browser test switches from 320 pixels to desktop and back with scripting disabled to check the stable position and target height.
