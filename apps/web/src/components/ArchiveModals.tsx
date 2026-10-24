import { useState } from "react";
import { ARCHIVE_EXTENSIONS, archiveStem, type ArchiveFormat, type DirEntry } from "@central/shared";
import { cx } from "../utils";
import { Modal } from "./ui";
import shared from "../styles/shared.module.css";
// The same summary/chips/notes vocabulary as the move dialog — these are its
// siblings on the file manager's selection toolbar.
import styles from "./MoveFilesModal.module.css";

function joinPath(dir: string, name: string): string {
    return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

function baseName(path: string): string {
    return path.slice(path.lastIndexOf("/") + 1);
}

function SelectionChips({ entries }: { entries: DirEntry[] }) {
    return (
        <div className={styles.chips}>
            {entries.slice(0, 8).map((e) => (
                <span key={e.name} className={cx(styles.chip, e.type === "dir" && styles["chip-dir"])} title={e.name}>
                    {e.type === "dir" ? "▸ " : ""}{e.name}
                </span>
            ))}
            {entries.length > 8 && <span className={shared.dim}>and {entries.length - 8} more</span>}
        </div>
    );
}

export interface ArchiveRequest { archive: string; format: ArchiveFormat }

/**
 * Name the archive a selection is packed into. Only collects the choice — the
 * packing is a task the caller starts, so the dialog closes straight away and
 * the run reports itself in the corner like any other.
 */
export function CreateArchiveModal({ dir, entries, siblings, onSubmit, onClose }: {
    dir: string;
    entries: DirEntry[];
    /** What's already in `dir`, to catch a name that's taken before the host refuses it. */
    siblings: DirEntry[];
    onSubmit: (req: ArchiveRequest) => void;
    onClose: () => void;
}) {
    const [format, setFormat] = useState<ArchiveFormat>("zip");
    const [name, setName] = useState(() => {
        const base = entries.length === 1 ? entries[0].name : (baseName(dir) || "archive");
        return base + ARCHIVE_EXTENSIONS.zip;
    });

    /** Swap the extension along with the format, unless the name no longer
     *  carries the old one — then it's the operator's and stays as typed. */
    function pickFormat(next: ArchiveFormat) {
        const oldExt = ARCHIVE_EXTENSIONS[format];
        if (name.endsWith(oldExt)) {
            setName(name.slice(0, -oldExt.length) + ARCHIVE_EXTENSIONS[next]);
        }
        setFormat(next);
    }

    const ext = ARCHIVE_EXTENSIONS[format];
    const problem = !name.trim()
        ? "Give the archive a name."
        : name.includes("/")
            ? "Just a name — it's written into the current folder."
            : !name.endsWith(ext)
                ? `A ${format} archive's name should end in ${ext}`
                : siblings.some((s) => s.name === name)
                    ? `Something called "${name}" is already here.`
                    : null;

    const what = entries.length === 1 ? `"${entries[0].name}"` : `${entries.length} items`;

    return (
        <Modal title={`Archive ${what}`} onClose={onClose} width={560}>
            <div className={styles.summary}>
                <span className={shared.dim}>From</span>
                <code className={shared.mono}>{dir}</code>
            </div>
            <SelectionChips entries={entries} />

            <div style={{ display: "flex", gap: 12, alignItems: "flex-end", marginTop: 12 }}>
                <label className={shared["login-field"]} style={{ flex: 1 }}>
                    <span>Archive name</span>
                    <input
                        className={shared.mono}
                        value={name}
                        spellCheck={false}
                        autoFocus
                        onChange={(e) => setName(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === "Enter" && !problem) {
                                onSubmit({ archive: joinPath(dir, name), format });
                            }
                        }}
                    />
                </label>
                <div className={shared.segmented} role="radiogroup" aria-label="Format">
                    {(Object.keys(ARCHIVE_EXTENSIONS) as ArchiveFormat[]).map((f) => (
                        <button
                            key={f}
                            type="button"
                            role="radio"
                            aria-checked={format === f}
                            className={cx(shared.segment, format === f && shared["segment-active"])}
                            onClick={() => pickFormat(f)}
                        >
                            {ARCHIVE_EXTENSIONS[f]}
                        </button>
                    ))}
                </div>
            </div>

            <div className={styles.notes}>
                {problem
                    ? <p className={styles.bad}>{problem}</p>
                    : <p className={shared.dim}>Written to <code className={shared.mono}>{joinPath(dir, name)}</code>.</p>}
                {format === "zip" && <p className={shared.dim}>Needs <code className={shared.mono}>zip</code> on the host; .tar.gz only needs <code className={shared.mono}>tar</code>.</p>}
            </div>

            <div className={shared["modal-actions"]} style={{ marginTop: 16 }}>
                <button className={shared.btn} type="button" onClick={onClose}>Cancel</button>
                <button
                    className={cx(shared.btn, shared["btn-primary"])}
                    type="button"
                    disabled={problem !== null}
                    onClick={() => onSubmit({ archive: joinPath(dir, name), format })}
                >
                    Create archive
                </button>
            </div>
        </Modal>
    );
}

export interface ExtractRequest { dest: string; overwrite: boolean }

/**
 * Choose where an archive unpacks. Defaults to a folder named after it: an
 * archive's top level is anyone's guess, and one that turns out to be forty
 * loose files is a mess to clean out of the folder it was sitting in.
 */
export function ExtractArchiveModal({ dir, archive, siblings, onSubmit, onClose }: {
    dir: string;
    /** Absolute path of the archive. */
    archive: string;
    siblings: DirEntry[];
    onSubmit: (req: ExtractRequest) => void;
    onClose: () => void;
}) {
    const stemDir = joinPath(dir, archiveStem(baseName(archive)));
    const [dest, setDest] = useState(stemDir);
    const [overwrite, setOverwrite] = useState(false);

    const problem = !dest.startsWith("/") ? "Enter an absolute path, starting with /" : null;
    const destName = parentOf(dest) === dir ? baseName(dest) : null;
    const existing = destName ? siblings.find((s) => s.name === destName) : undefined;

    return (
        <Modal title={`Extract "${baseName(archive)}"`} onClose={onClose} width={560}>
            <label className={shared["login-field"]}>
                <span>Extract into</span>
                <input
                    className={shared.mono}
                    value={dest}
                    spellCheck={false}
                    autoFocus
                    onChange={(e) => setDest(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter" && !problem) {
                            onSubmit({ dest, overwrite });
                        }
                    }}
                />
            </label>
            <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                <button type="button" className={cx(shared.btn, shared["btn-sm"])} onClick={() => setDest(stemDir)} disabled={dest === stemDir}>
                    New folder <code className={shared.mono}>{archiveStem(baseName(archive))}/</code>
                </button>
                <button type="button" className={cx(shared.btn, shared["btn-sm"])} onClick={() => setDest(dir)} disabled={dest === dir}>
                    This folder
                </button>
            </div>

            <label style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 12 }}>
                <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
                Replace files that already exist
            </label>

            <div className={styles.notes}>
                {problem && <p className={styles.bad}>{problem}</p>}
                {!problem && existing && existing.type !== "dir" && (
                    <p className={styles.bad}>A file called <code className={shared.mono}>{existing.name}</code> is in the way.</p>
                )}
                {!problem && existing?.type === "dir" && (
                    <p className={styles.warn}>
                        <code className={shared.mono}>{existing.name}/</code> already exists — the archive is unpacked into it,
                        {overwrite ? " replacing files with the same names." : " keeping files that are already there."}
                    </p>
                )}
                {!problem && !existing && dest !== dir && (
                    <p className={shared.dim}>The folder is created if it doesn't exist.</p>
                )}
            </div>

            <div className={shared["modal-actions"]} style={{ marginTop: 16 }}>
                <button className={shared.btn} type="button" onClick={onClose}>Cancel</button>
                <button
                    className={cx(shared.btn, shared["btn-primary"])}
                    type="button"
                    disabled={problem !== null || (existing !== undefined && existing.type !== "dir")}
                    onClick={() => onSubmit({ dest, overwrite })}
                >
                    Extract
                </button>
            </div>
        </Modal>
    );
}

function parentOf(path: string): string {
    const idx = path.lastIndexOf("/");
    return idx <= 0 ? "/" : path.slice(0, idx);
}
