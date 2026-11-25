# Named chart layouts

Use **Layouts** beside the chart-grid selector to save a new named layout or load, rename and delete a saved copy. **Save** immediately saves the active named layout; if the current charts are unnamed, it opens the layout manager so you can give them a name.

Each layout includes the grid arrangement, all chart symbols and timeframes, chart types, log-scale options, comparisons, complete indicator settings (including linked RSI sources), drawings, active chart and symbol/crosshair/replay synchronization preferences. Switching layouts rebuilds their chart panes and reloads market data. The market history and installed custom-indicator source files remain managed separately. Zoom, manual price-scale ranges and a running replay position are not part of the saved setup.

Named layouts autosave when chart settings or drawings change. Repeated saves without chart changes do not rewrite the saved copy. Switching first flushes the outgoing layout's save; unnamed charts are preserved under an automatically generated **Unsaved charts …** name before another layout is loaded. Save failures prevent switching, leaving the current charts intact. Invalid saved snapshots are rejected before current panes are destroyed.

With **Cursor** selected, click an existing drawing to select it. Drag its body to move the whole drawing, or drag a round handle to adjust that point. Press **Esc** during a drag to cancel it. Double-click a drawing, or select it and press **Enter** or use **Edit selected drawing** in the drawing toolbar, to edit its UTC time and price coordinates, color, note text or position reward/risk ratio. **Apply** saves the edits; **Cancel** leaves the drawing unchanged. Indicator-generated arrows and levels remain controlled by their indicator settings.

Watchlists, favorites, paper-trading accounts, strategies, theme and other general preferences stay shared. Each layout has its own drawing snapshot; editing one does not alter another saved layout's drawings. Deleting a saved copy requires confirmation and leaves the currently open charts intact.

Named copies live in `data/chart-layouts.json`, written atomically. Current working charts remain in `data/state.json`, with `activeChartLayoutId` identifying their named copy. Older browser-state saves cannot replace the separate named-layout file. Back up both files to transfer the layouts together with general preferences.
