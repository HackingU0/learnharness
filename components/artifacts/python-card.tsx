"use client";

import { StoredImageCard } from "@/components/artifacts/image-card";
import type { ArtifactPartProps, PythonDetails } from "@/src/core";
import { tr } from "@/src/core";

/**
 * The python card (ml-math plan 3.3). The learner never sees the code, its
 * output or its errors, so the card reads only the status-and-snapshots
 * payload, never the call's input or the result text (tracebacks quote code
 * lines). A check is one muted line; show: true renders the figures from the
 * session's image snapshots, like show_image. A run that did not succeed
 * renders nothing (owner, 2026-11-28); the model still reads the error. While
 * the call runs, LiveToolCard shows the activity label alone (private input).
 */

function isPythonDetails(value: unknown): value is PythonDetails {
	const v = value as Partial<PythonDetails> | null | undefined;
	return typeof v?.show === "boolean" && (v.status === "ok" || v.status === "error") && Array.isArray(v.figures) &&
		v.figures.every((f) => typeof f?.snapshotId === "string" && /^[a-f0-9]{64}$/.test(f.snapshotId));
}

export function PythonCard({ part }: ArtifactPartProps) {
	const details = part.state === "output-available" && isPythonDetails(part.output) ? part.output : undefined;
	if (details?.status !== "ok") return null;
	if (details.show && details.figures.length > 0) {
		return <>{details.figures.map((figure, index) => (
			<StoredImageCard key={index} details={{ snapshotId: figure.snapshotId, path: `figure-${index + 1}.png` }} figure />
		))}</>;
	}
	return (
		<p data-testid="python-card" className="my-1 w-full max-w-2xl select-none text-xs text-muted-foreground">
			{tr("已用 Python 核对", "Checked with Python")}
		</p>
	);
}
