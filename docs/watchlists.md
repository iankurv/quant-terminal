# Expanded market watchlists

The seven existing watchlists contain a snapshot of public US, NSE and BSE listings. Existing symbols and their order are preserved; new symbols are appended alphabetically. Repeated symbols within a list are removed. A symbol can appear in both an ETF list and a sector list.

Every account, including the installation owner, starts with its own copy of the published market watchlists and stock lists. These defaults are also added once to accounts that already exist. Existing personal lists, extra symbols, favorites and other saved work are preserved. Use **+ List** to create your own watchlists; editing a list or starring a stock affects only your account. Later owner edits do not automatically replace anyone's lists.

- **US Stocks**: non-test Nasdaq Trader listings outside the ETF, warrant, right and debt categories. Share classes and preferred stock symbols use Yahoo-compatible notation.
- **US ETFs**: all non-test ETF-flagged listings in the two Nasdaq Trader directories.
- **NSE Stocks**: NSE main-board and SME equity directories.
- **BSE Stocks**: active BSE equity listings with equity ISINs, excluding identified ETFs.
- **Indian ETFs**: NSE's ETF directory and identified active BSE ETFs.
- **US Sectors**: sector-related US ETFs and US-provider index matches from Yahoo's public lookup.
- **Indian Sectors**: the 34 sectors in NSE Indices' official sectoral directory appear first, followed by the other imported NSE and BSE indices. Readable names appear in the watchlist and chart titles, and the filter accepts names as well as symbols.

Use **Filter this list by symbol** to find an existing entry. The arrow buttons show 25 symbols per page. Only the displayed page and paper-trading symbols request prices, and quote refreshes do not overlap. **+ Add** still opens the full symbol search to add another entry.

**US Sectors** and **US ETFs** show the ticker first and the available fund or index name beneath it. Names wrap so you can read sector wording such as Technology or Financials directly in the list; the full name is also in the hover label and can be searched in the filter. Lists named **USA Sectors** or **USA ETFs** use the same display. A fund's name is its published description, not a separate sector classification; broad-market and multi-sector funds may cover several sectors.

Drag the vertical divider beside the watchlist left or right to resize the sidebar and chart area. The width saves automatically and is shared across chart layouts. Double-click the divider to restore its default width. You can also Tab to the divider and use Left/Right (20 pixels, or 50 with Shift), Home (minimum width), or End (maximum width). The chart keeps at least 320 pixels and the sidebar at least 260 pixels on desktop; the sidebar and divider stay hidden on screens 900 pixels wide or smaller.

The **↑ / ↓ stock buttons** change the active chart to the previous or next symbol in the filtered list and automatically cross page boundaries. You can also Tab into the stock list (or click a stock) and press **Up / Down**. Navigation stops at the first and last matching symbol. Search fields, dropdowns and removal buttons keep their normal keyboard behavior. If the chart's symbol is outside the filtered list, either stock button starts at the first symbol on the displayed page.

Click **☆** beside a stock, ETF or index to favorite it, or **★** to undo. Favorites are saved per user and move to the top of every watchlist in that user's account that already contains them. Starring returns to page one without changing the chart. Matching favorites always fit on page one, which expands if you have more than 25 favorites; later pages still contain up to 25 other entries. Filters and arrow navigation follow the same favorite-first order. Unstarring restores the symbol's original list order; removing a symbol from a list does not erase its favorite preference in other lists. The owner's favorites are not included in the defaults.

The fixed default-list snapshot is stored in `data/default-watchlists.json`. It contains only watchlist names, symbols and their display names. Each user's copies and personal favorites remain in that user's `state.json`; saved layouts, chart settings and indicators are not shared by this snapshot. An older open tab cannot overwrite the newly installed defaults, and any additional personal lists or symbols from that tab are retained.

This is a listing snapshot, not an automatically synchronized directory. Source coverage and Yahoo index lookup limits mean it cannot guarantee every possible instrument or public chart history for every listing. Prices retain their provider's existing delays. The latest import's source URLs, names, counts and exclusions are recorded in `data/watchlist-catalog-2026-10-28.json`; the saved layout is backed up before installation.

## NSE sector history

The sector catalog is in `public/lib/nse-sectors.js`, checked against https://www.niftyindices.com/indices/equity/sectoral-indices on 28 October 2026. Sectors missing from Yahoo use an `NSE:` symbol and NSE Indices' official public historical-data service. Known Yahoo sectors also use that service when Yahoo fails or returns only a single quote instead of history. Requests follow the public site's one-year windows and are cached; older history is fetched only as needed, back to the first available years.

Official history supports daily, weekly and monthly charts and updates after the market closes. The selected Bars, Candles or Line style is preserved. Real OHLC is retained for dates where NSE supplies it. Where NSE publishes only closes, daily bars are closing-price ticks; weekly/monthly bars use the first, highest, lowest and last observed prices. Those ranges can omit intraday extremes, so their O/H/L legend values are marked with an asterisk and an explanatory chart note. Old close-only history does not downgrade newer real OHLC. Indicators that use high/low operate on the published observations; RSI with Close as its source uses those closes directly. Intraday requests for the added `NSE:` symbols show an explicit daily-history message.

Yearly requests load in batches of at most four. Valid historical responses are also cached under `data/cache/nse-history/` across restarts (30 minutes for the current year, one day for older years). Quote requests fetch only needed recent history. Known sparse Yahoo sources use the working NSE fallback for 30 minutes before retrying Yahoo. The main chart and indicator values render before comparison symbols finish loading.

Catalog installations set `watchlistsRevision` in saved state. The server preserves the imported lists and names when an older tab saves a chart with an earlier or missing revision. Updated clients adopt the current lists from the response; after a page refresh, normal watchlist additions and removals work as usual. Future manual catalog imports must advance that revision.
