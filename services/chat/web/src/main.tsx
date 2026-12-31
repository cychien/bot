import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { finishConnectionTab } from "./connectionWindow";
import { Restart } from "./Restart";
import { forgetSaved } from "./saving";
import { holdStill } from "./touch";
import { isHomeScreenApp } from "./ui/media";
import "./app.css";

finishConnectionTab(() => {
  holdStill();
  if (isHomeScreenApp()) void forgetSaved();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <Restart>
        <App />
      </Restart>
    </StrictMode>,
  );

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
});
