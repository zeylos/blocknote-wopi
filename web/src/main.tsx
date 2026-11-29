import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { readLaunchConfig } from "./config";

createRoot(document.getElementById("root")!).render(<App config={readLaunchConfig()} />);
