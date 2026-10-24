import type { BinaryPart } from "./binary";

// ---- Files -------------------------------------------------------------------

export type DirEntryType = "file" | "dir" | "symlink" | "other";

export interface DirEntry {
    name: string;
    type: DirEntryType;
    sizeBytes: number;
    /** ms epoch */
    modifiedAt: number;
    /** e.g. "rwxr-xr-x" */
    permissions: string;
}

/** How a device node is likely to be used, so the picker can group and explain
 *  the list instead of showing bare paths. Derived from the path alone — nothing
 *  here opens the device to ask it what it is. */
export type HostDeviceKind = "serial" | "gpu" | "video" | "tun" | "other";

/** A device node on a host that could be mapped into a container (compose's
 *  `devices:`). Produced by scanning a fixed set of `/dev` locations — see
 *  `features/files/host-devices.ts`; it is not a full `/dev` listing. */
export interface HostDevice {
    /** The path to map. The stable `/dev/serial/by-id/...` symlink when the
     *  device has one — USB serial nodes get renumbered across reboots and
     *  re-plugs, so the raw `/dev/ttyACM0` is the wrong thing to write into a
     *  compose file when a by-id name exists. */
    path: string;
    /** The device node `path` ultimately points at, e.g. `/dev/ttyACM0`. Equal
     *  to `path` when it isn't reached through a symlink. */
    node: string;
    kind: HostDeviceKind;
    /** Other paths reaching the same node — the raw node behind a by-id symlink,
     *  or a second by-id alias for a multi-interface adapter. */
    aliases: string[];
    /** Human name recovered from the by-id filename (e.g. "dresden elektronik
     *  ingenieurtechnik GmbH ConBee II DE2667394"), absent when there's no such
     *  name to read one from. */
    label?: string;
}

export interface HostDevices {
    devices: HostDevice[];
    /** Set when the scan itself failed; `devices` is empty then. An empty list
     *  with no error means the host genuinely has none of the scanned nodes. */
    error?: string;
}

export interface FileContent {
    path: string;
    /** Text (utf8) or, for images, the base64-encoded bytes (see `encoding`). */
    content: string;
    sizeBytes: number;
    truncated: boolean;
    /** True when the file looks binary; content will be empty unless it's an image. */
    binary: boolean;
    /** How `content` is encoded. Absent means plain utf8 text. */
    encoding?: "base64";
    /** MIME type for renderable files (currently images), e.g. "image/png". */
    mimeType?: string;
}

// ---- Archives ----------------------------------------------------------------------

/** What the file manager can pack a selection into. */
export type ArchiveFormat = "zip" | "tar.gz";

export const ARCHIVE_EXTENSIONS: Record<ArchiveFormat, string> = { "zip": ".zip", "tar.gz": ".tar.gz" };

/** Which tool reads an archive. Every compressed tar goes to `tar`, which
 *  recognises the compression itself on extraction. */
export type ArchiveReader = "zip" | "tar";

const TAR_SUFFIX_RE = /\.(tar|tar\.gz|tgz|tar\.bz2|tbz2?|tar\.xz|txz|tar\.zst|tzst)$/i;

/** How an archive with this name would be unpacked, or null if it isn't one
 *  the file manager can extract. Decided by name alone: it's what the operator
 *  sees, and a misnamed file fails with the tool's own error. */
export function archiveReaderFor(name: string): ArchiveReader | null {
    if (/\.zip$/i.test(name)) {
        return "zip";
    }
    return TAR_SUFFIX_RE.test(name) ? "tar" : null;
}

/** The name with its archive extension removed — `site.tar.gz` → `site` — for
 *  the folder an archive unpacks into by default. */
export function archiveStem(name: string): string {
    const stem = name.replace(/\.zip$/i, "").replace(TAR_SUFFIX_RE, "");
    return stem || name;
}

// ---- Mounts ------------------------------------------------------------------------
//
// Every real (non-pseudo) filesystem currently mounted on a host — driven by
// `findmnt --real` on the agent (see apps/server/src/host-mounts.ts), cross-checked
// against /etc/fstab and, for ZFS mounts, `zfs get canmount` to answer "will this
// survive a reboot" — the two mechanisms don't overlap (ZFS mounts are governed by
// zfs-mount.service, not fstab, and normally never appear in fstab at all).

export interface MountAutoMountInfo {
    /** Whether this mount is expected to come back after a reboot. */
    enabled: boolean;
    /** What mechanism (if any) is responsible. */
    source: "fstab" | "zfs" | "none";
    /** Human-readable reason, e.g. "noauto in /etc/fstab", "canmount=off". */
    detail: string;
}

export interface MountInfo {
    /** findmnt's "source" — a block device path, a ZFS dataset name, "tmpfs", etc. */
    device: string;
    mountpoint: string;
    fstype: string;
    options: string[];
    sizeBytes: number;
    usedBytes: number;
    availBytes: number;
    autoMount: MountAutoMountInfo;
}

export interface MountsState {
    /** False when `findmnt` isn't present (non-Linux hosts). */
    available: boolean;
    error?: string;
    mounts: MountInfo[];
}


// ---- Operations ----------------------------------------------------------------

export interface FilesOperations {
    listDir: { data: { serverId: string; path: string }; response: { path: string; entries: DirEntry[] } };
    read: { data: { serverId: string; path: string }; response: FileContent };
    write: { data: { serverId: string; path: string; content: string }; response: void };
    // Append one slice of an upload — binary-safe, unlike writeFile's utf8 text.
    //
    // `content` is a handle, not the bytes (see BinaryPart): the browser passes
    // a slice of the `File` straight through, the control plane receives a
    // stream off the socket, and neither ever holds it. The call is framed as
    // multipart automatically because this field is binary — nothing here or in
    // the handler mentions the framing.
    //
    // A file larger than UPLOAD_REQUEST_BYTES arrives as several of these calls
    // sharing one `uploadId`, which is what keeps memory flat for a file of any
    // size. `offset` is where this slice belongs and must be exactly what the
    // host has already written — the host checks, so a lost or duplicated call
    // fails the upload instead of silently corrupting the file. The bytes land
    // in a temp file until the call with `final`, which puts it in place.
    upload: {
        data: { serverId: string; path: string; uploadId: string; offset: number; final: boolean; content: BinaryPart };
        /** Total bytes on the host so far, as the host counted them. */
        response: { bytesWritten: number };
    };
    createDir: { data: { serverId: string; path: string }; response: void };
    delete: { data: { serverId: string; path: string }; response: void };
    rename: { data: { serverId: string; from: string; to: string }; response: void };
    // Mounts — every real filesystem currently mounted, and whether it'll survive a reboot.
    getMounts: { data: { serverId: string }; response: MountsState };
    // Mappable device nodes (`/dev/serial/by-id`, tty, dri, video, tun) — what the
    // compose editor's `devices:` picker offers, not a full /dev listing.
    listDevices: { data: { serverId: string }; response: HostDevices };
}
