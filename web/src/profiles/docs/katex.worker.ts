import type { FormulaMessage, FormulaRequest } from "./formula-protocol";
import { renderRequest } from "./katex-core";

interface WorkerScope {
  onmessage: ((event: MessageEvent<FormulaRequest>) => void) | null;
  postMessage(message: FormulaMessage): void;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = (event) => scope.postMessage(renderRequest(event.data));
// A first render in a cold worker takes longer than later ones. The time limit of the page must not count that start.
renderRequest({ id: 0, source: String.raw`\frac{a}{b} + \sqrt{x^2} + \sum_{i=0}^{n} \begin{pmatrix}1&2\\3&4\end{pmatrix}`, displayMode: true });
scope.postMessage({ ready: true });
