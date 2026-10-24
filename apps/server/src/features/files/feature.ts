import type {
    DirEntry,
    FileContent,
    HostDevices,
    MountsState,
    TaskFilesArchiveCreate,
    TaskFilesArchiveCreateResult,
    TaskFilesArchiveExtract,
    TaskFilesArchiveExtractResult,
} from "@central/shared";
import { defineFeature } from "../../feature";
import type { Fleet } from "../../fleet";
import { requireAgent, type TaskCtx } from "../../tasks/types";
import { createArchive, extractArchive } from "./archive";
import { getMounts } from "./host-mounts";
import { listHostDevices } from "./host-devices";

export const createFilesFeature = (fleet: Fleet) => defineFeature({
    id: "files",
    name: "Files",
    description: "Remote filesystem browsing/editing, mount info, and device inventory on a host.",
    experimental: false,
    ops: {
        async listDir(data) {
            return fleet.get(data.serverId).listDir(data.path);
        },

        async read(data) {
            return fleet.get(data.serverId).readFile(data.path);
        },

        async write(data) {
            await fleet.get(data.serverId).writeFile(data.path, data.content);
        },

        async upload(data) {
            // `data.content` is a stream off the incoming request, not bytes,
            // and this may be one slice of a much larger file. Nothing here has
            // to know either — which is the point.
            return fleet.get(data.serverId).uploadFile(data.path, data.content, {
                uploadId: data.uploadId,
                offset: data.offset,
                final: data.final,
            });
        },

        async createDir(data) {
            await fleet.get(data.serverId).createDir(data.path);
        },

        async delete(data) {
            await fleet.get(data.serverId).deletePath(data.path);
        },

        async rename(data) {
            await fleet.get(data.serverId).renamePath(data.from, data.to);
        },

        async getMounts(data) {
            return getMounts(fleet.get(data.serverId));
        },

        /** Lives here rather than under Docker: it's host hardware inventory, the
         *  same shelf as `getMounts`, and works on a host with no Docker at all.
         *  The compose editor's `devices:` picker is just its first caller. */
        async listDevices(data) {
            return listHostDevices(fleet.get(data.serverId));
        },
    },
    tasks: {
        async files_archive_create(spec: TaskFilesArchiveCreate, ctx: TaskCtx): Promise<TaskFilesArchiveCreateResult> {
            await createArchive(requireAgent(ctx, "files_archive_create"), spec, ctx.log);
            return { kind: "files_archive_create", archive: spec.archive };
        },

        async files_archive_extract(spec: TaskFilesArchiveExtract, ctx: TaskCtx): Promise<TaskFilesArchiveExtractResult> {
            await extractArchive(requireAgent(ctx, "files_archive_extract"), spec, ctx.log);
            return { kind: "files_archive_extract", dest: spec.dest };
        },
    },
});


