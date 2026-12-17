import { READER_CSS } from "@reader/dom";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./lab.css";

const style = document.createElement("style");
style.textContent = READER_CSS;
document.head.appendChild(style);

createRoot(document.getElementById("root")!).render(<App />);
