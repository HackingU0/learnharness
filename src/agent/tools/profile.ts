import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { invalidInputResult, toToolResult } from "../tool-execute.ts";

export interface ProfileToolContext {
	/** Appends one line to the learner's profile. Returns why nothing was
	 *  written, or null on success. */
	appendProfile?: (line: string) => string | null;
}

const updateProfileInput = Type.Object({
	addition: Type.String({ minLength: 1, pattern: "\\S", description: "The one line to add to the learner's profile." }),
});

export function updateProfileTool(appendProfile: (line: string) => string | null): AgentTool<typeof updateProfileInput> {
	return {
		name: "update_profile",
		label: "update_profile",
		description:
			"Append one line to the end of the learner's profile (Settings → About me). Only long-lived facts the learner " +
			"has told you: courses, foundations studied, learning purpose, preferences. No guesses and no sensitive " +
			"personal information. First ask them about the exact line: ask_user_question with options Yes / No or, " +
			"where you lack it (practice), a question in your reply between problems. Call this only after an explicit " +
			"yes to that exact line. At most one or two proposals per session. If the profile would exceed its length " +
			"limit, the call fails and nothing is written.",
		parameters: updateProfileInput,
		executionMode: "sequential",
		execute: async (_toolCallId, { addition }) => {
			const problem = appendProfile(addition.replace(/\s+/g, " ").trim());
			return problem ? invalidInputResult("update_profile", [problem, "nothing was written"]) : toToolResult("Added to the learner's profile.");
		},
	};
}
