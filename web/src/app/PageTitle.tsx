import type { Ref } from "react";

/** The file name as a large title above the document. It is not part of the document and it does not print. */
export function PageTitle({ fileName, titleRef }: { fileName: string; titleRef: Ref<HTMLDivElement> }) {
  return (
    <div className="page-title" role="heading" aria-level={1} data-testid="file-name" ref={titleRef}>
      {fileName}
    </div>
  );
}
