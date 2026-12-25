import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { finishConnectionTab } from "./connectionWindow";
import { holdStill } from "./touch";
import "./app.css";

finishConnectionTab(() => {
  holdStill();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
});
