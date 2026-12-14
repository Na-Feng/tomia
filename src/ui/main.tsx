import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App";
import { IconContext } from "./icons";

const root = document.getElementById("root");
if (!root) throw new Error("Root element not found");
createRoot(root).render(
  <StrictMode>
    <IconContext.Provider value={{ weight: "regular" }}>
      <App />
    </IconContext.Provider>
  </StrictMode>,
);
