import { validateIndicator } from "../lib/indicators.js";

// Preview in the user's browser before saving over their working script.
export async function validateCustomSource(code, importModule = (url) => import(url)) {
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  try {
    const { default: def } = await importModule(url);
    return validateIndicator({
      group: "Custom",
      overlay: true,
      inputs: [],
      outputs: [{ key: "value", label: def?.name || def?.id, kind: "line", color: "#ff9800" }],
      ...def,
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
