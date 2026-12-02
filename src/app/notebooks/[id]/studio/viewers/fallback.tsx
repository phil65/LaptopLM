import { Download } from "lucide-react";

import { sourcesText, type StudioOutputView } from "../data";

// Any ready output whose type has no viewer of its own yet: what it is and its files.

const ROLE_LABELS: Record<string, string> = {
  mp3: "Audio (MP3)",
  mp4: "Video (MP4)",
  pdf: "PDF",
  pptx: "PowerPoint",
  png: "Image (PNG)",
  image: "Image",
};

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function FallbackViewer({ output }: { output: StudioOutputView }) {
  return (
    <div className="grid gap-4 text-sm">
      <p className="text-muted-foreground">
        Made from {sourcesText(output.sourceIds.length)}. This kind of output has no
        viewer here yet.
      </p>
      {output.files.length > 0 && (
        <section aria-label="Files" className="grid gap-2">
          <h4 className="text-xs font-medium text-muted-foreground">Files</h4>
          <ul className="grid gap-1">
            {output.files.map((file) => (
              <li key={file.url}>
                <a
                  href={file.url}
                  download
                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted"
                >
                  <Download
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <span className="flex-1">
                    {ROLE_LABELS[file.role] ?? file.role}
                    {file.index !== undefined && ` ${file.index + 1}`}
                  </span>
                  <span className="text-xs text-muted-foreground">{size(file.size)}</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
