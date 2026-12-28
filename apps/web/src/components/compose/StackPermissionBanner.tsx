import { useCallback, useEffect, useState } from "react";
import type { StackPermissionIssue } from "@central/shared";
import { api } from "../../api";
import { useCan } from "../../hooks/usePermissions";
import { cx } from "../../utils";
import { ErrorBanner, WarnBanner } from "../ui";
import shared from "../../styles/shared.module.css";

const owner = (i: StackPermissionIssue) => (i.gid === undefined ? String(i.uid) : `${i.uid}:${i.gid}`);

function explain(i: StackPermissionIssue) {
    const verb = i.problem === "not-readable" ? "read" : "write to";
    return (
        <>
            <strong>{i.service}</strong> runs as user {i.uid} and can't {verb} <code>{i.source}</code>
            {i.problem === "missing"
                ? ", which doesn't exist yet: Docker creates it owned by root."
                : `, which belongs to ${i.owner?.uid}:${i.owner?.gid} (mode ${i.owner?.mode}).`}
        </>
    );
}

/** Mounted folders a stack's services can't use. Renders nothing when there are
 *  none, or when the check itself couldn't run. */
export function StackPermissionBanner({ stackId }: { stackId: string }) {
    const [issues, setIssues] = useState<StackPermissionIssue[]>([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const canFix = useCan()("panel.compose.write");

    const load = useCallback(async () => {
        setIssues(await api("compose", "checkPermissions", { stackId }).catch(() => []));
    }, [stackId]);
    useEffect(() => { void load(); }, [load]);

    async function fix(i: StackPermissionIssue) {
        const what = i.problem === "missing"
            ? `Create ${i.source}, owned by ${owner(i)}?`
            : `Change the owner of ${i.source} from ${i.owner?.uid}:${i.owner?.gid} to ${owner(i)}?\n\nOnly the folder itself is changed, not what's in it.`;
        if (!confirm(what)) {
            return;
        }
        setBusy(true);
        setError(null);
        try {
            await api("compose", "fixPermissions", { stackId, source: i.source });
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
        await load();
        setBusy(false);
    }

    if (issues.length === 0) {
        return null;
    }
    return (
        <>
            <WarnBanner title="Some folders may not be usable by this stack">
                {issues.map((i) => (
                    <div key={`${i.service}:${i.target}`} style={{ display: "flex", alignItems: "center", gap: 10, overflowWrap: "anywhere" }}>
                        <span style={{ flex: 1, minWidth: 0 }}>
                            {explain(i)}
                            {i.fixBlocked === "outside" && " It's outside the stack's directory, so change it on the host if this service needs it."}
                            {i.fixBlocked === "shared" && " Another service uses it as a different user, so they need a common group or user."}
                        </span>
                        {!i.fixBlocked && canFix && (
                            <button type="button" className={cx(shared.btn, shared["btn-sm"])} disabled={busy} onClick={() => void fix(i)}>
                                {i.problem === "missing" ? "Create folder" : "Fix owner"}
                            </button>
                        )}
                    </div>
                ))}
                <span className={shared.dim}>Restart the stack after fixing it.</span>
            </WarnBanner>
            {error && <ErrorBanner>{error}</ErrorBanner>}
        </>
    );
}
