import { transform } from "sucrase";
import runtime from "virtual:preview-react";

export function componentPage(text: string): string {
  const { code } = transform(text, { transforms: ["jsx", "typescript", "imports"], production: true });
  return `<style>body{font:16px system-ui}</style><div id="root"></div>
<script>
window.addEventListener("error", event => { document.body.textContent = event.message; });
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
const Component = exports.default || (typeof App === "function" ? App : null);
if (Component) ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(Component));
</script>`;
}
