# RSI swing-high drawdown

`custom/rsi-swing-drawdown.js` draws a red arrow from the most recent confirmed swing high to the low of the candle where the selected RSI first crosses below 10.

- Drawdown = `(swing high − trigger candle low) / swing high × 100`.
- The default swing high has two candles on each side. A later, lower swing high replaces an earlier higher one once confirmed.
- Staying below 10 adds no extra arrows. A recovery to 10 or higher allows the next crossing to mark another drawdown.
- It uses the RSI output already on the chart, including its length, source and higher timeframe mapping. Logarithmic display and shading do not change the RSI values.
- The current candle's signal and its swing confirmation are provisional until that candle closes. Historical signals use only the prices and RSI available by their trigger candle.
- Peaks come from loaded chart history. Loading more bars can provide an earlier peak when none was available before.
- The chart table shows the arithmetic average drawdown and signal count across all loaded history, independent of zoom. It excludes signals on the latest candle, even when the market is closed, so forming signals never affect the historical average. With no historical signals, the average shows “—”. It recalculates when candles, the linked RSI, threshold or swing settings change, and only uses candles reached during replay.

When the chart has one RSI, the drawdown indicator links to it automatically, including after adding the indicator, resetting its defaults or opening an older saved layout. A valid existing RSI selection is preserved. If the chart has several RSIs, choose the desired RSI output in the drawdown settings; if there is no RSI, add one first. The source selector lists only RSI outputs. Its own timeframe stays **Same as chart**, while it follows the selected RSI's settings and timeframe. Change the threshold or the candles on each side in its settings if needed.

Arrows are recalculated with the indicator. They do not alter or remove hand-drawn chart annotations. This indicator needs its linked RSI in the chart; standalone alerts and strategy tests do not carry that link.
