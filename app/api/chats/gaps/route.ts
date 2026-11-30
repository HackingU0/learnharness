import { graphToolsEnabled, openGapsFromStore } from "@/src/core";
import { effectiveSettings, stores } from "@/src/server";

export const dynamic = "force-dynamic";

/** The home screen's open-gap count (2026-11): the same read list_open_gaps
 *  gives the agents. `available` is false when the map tools are switched
 *  off — a practice session could not see the gaps to retest them. */
export async function GET() {
	const available = graphToolsEnabled(effectiveSettings());
	const count = available ? openGapsFromStore(stores.chatStore).reduce((n, s) => n + s.gaps.length, 0) : 0;
	return Response.json({ available, count });
}
