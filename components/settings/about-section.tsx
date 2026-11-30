"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { LEARNER_PROFILE_MAX_CHARS, tr } from "@/src/core";

const PLACEHOLDER = tr(
	"在修课程：\n学过的数学和编程：\n学习目的：\n偏好（例如：先看例子还是先看推导）：",
	"Current courses:\nMath and programming I've studied:\nWhy I'm learning:\nPreferences (e.g. examples first or derivations first):",
);

export function AboutSection({ profile, load, save }: { profile: string; load: () => Promise<string | null>; save: (next: string) => Promise<boolean> }) {
	const [edit, setEdit] = useState<{ draft: string; base: string; conflict: boolean } | null>(null);
	const [saving, setSaving] = useState(false);
	const submit = async () => {
		if (edit === null) return;
		setSaving(true);
		const latest = await load();
		if (latest !== null) {
			if (latest !== edit.base) setEdit({ draft: edit.draft, base: latest, conflict: true });
			else if (await save(edit.draft)) setEdit(null);
		}
		setSaving(false);
	};
	return (
		<>
			<Textarea
				aria-label={tr("关于我", "About me")}
				data-testid="learner-profile"
				className="min-h-48 font-prose"
				placeholder={PLACEHOLDER}
				maxLength={LEARNER_PROFILE_MAX_CHARS}
				value={edit?.draft ?? profile}
				disabled={saving}
				onChange={(event) => {
					const draft = event.target.value;
					setEdit((current) => current ? { ...current, draft } : { draft, base: profile, conflict: false });
				}}
			/>
			{edit?.conflict && (
				<p role="alert" data-testid="learner-profile-conflict" className="whitespace-pre-wrap text-sm text-destructive">
					{tr(
						`“关于我”在你编辑时已被更新，当前保存的内容是：${edit.base}。确认草稿无误后再点“保存”会覆盖它。`,
						`About me was updated while you were editing. The saved text is now: ${edit.base}. Save again to overwrite it with your draft.`,
					)}
				</p>
			)}
			<Button type="button" size="xs" variant="outline" className="cursor-pointer self-end disabled:cursor-not-allowed" data-testid="learner-profile-save" disabled={saving || edit === null || edit.draft === edit.base} onClick={() => void submit()}>
				{saving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
			</Button>
		</>
	);
}
