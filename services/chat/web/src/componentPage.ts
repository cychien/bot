import { transform } from "sucrase";
import runtime from "virtual:preview-react";
import { BLANK } from "./preview";

export function componentPage(text: string): string {
  const { code } = transform(text, { transforms: ["jsx", "typescript", "imports"], production: true });
  return `<style>body{margin:0;font:16px/1.5 system-ui,sans-serif}</style><div id="root"></div>
<script>
const reportBlank = () => setTimeout(() => {
  if (!document.getElementById("root").hasChildNodes()) parent.postMessage("${BLANK}", "*");
});
window.addEventListener("error", reportBlank);
${runtime}
const exports = {};
function require(name) {
  if (name === "react") return React;
  if (name === "react-dom" || name === "react-dom/client") return ReactDOM;
  throw Error("Preview only includes React and ReactDOM. Missing " + name);
}
</script>
<script>
${code.replace(/<\/script/gi, "<\\/script")}
const Component = exports.default || (typeof App === "function" ? App : Object.values(exports).find(value => typeof value === "function"));
if (Component) ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(Component));
else reportBlank();
</script>`;
}
