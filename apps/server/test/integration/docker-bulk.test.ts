import { expect, test } from "bun:test";
import type { ExecResult, HostAgent } from "../../src/host-agent";
import { dockerContainersAction } from "../../src/features/docker/docker";

// A bulk action is one `docker <verb> id…` call. Docker acts on each id on its
// own and exits non-zero if any refused, so the run has to fail — naming how
// many — without having stopped the others.

function makeAgent(result: ExecResult) {
    const ran: string[][] = [];
    const agent = {
        runStream: async (argv: string[], onChunk: (s: "stdout" | "stderr", d: string) => void) => {
            ran.push(argv);
            if (result.stdout) {
                onChunk("stdout", result.stdout);
            }
            if (result.stderr) {
                onChunk("stderr", result.stderr);
            }
            return result;
        },
    } as unknown as HostAgent;
    return { agent, ran };
}

test("every id goes into one docker call, behind the action's verb", async () => {
    const { agent, ran } = makeAgent({ stdout: "a1\nb2\n", stderr: "", code: 0 });
    await dockerContainersAction(agent, ["a1", "b2"], "remove");
    expect(ran).toEqual([["docker", "rm", "-f", "a1", "b2"]]);
});

test("a partial failure fails the run and says how many didn't go", async () => {
    const { agent } = makeAgent({
        stdout: "a1\n",
        // What docker actually prints: the daemon's reason, then a summary line
        // naming the same container again — two lines, one failure.
        stderr: "Error response from daemon: cannot start a paused container, try unpause instead\nfailed to start containers: b2\n",
        code: 1,
    });
    const err = await dockerContainersAction(agent, ["a1", "b2"], "start").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("1 of 2 containers failed to start: Error response from daemon: cannot start a paused container, try unpause instead");
});

test("ids and verbs are checked before anything runs", async () => {
    const { agent, ran } = makeAgent({ stdout: "", stderr: "", code: 0 });
    await expect(dockerContainersAction(agent, ["ok", "--rm"], "stop")).rejects.toThrow("Invalid container id");
    await expect(dockerContainersAction(agent, ["ok"], "explode" as never)).rejects.toThrow("Unsupported container action");
    await expect(dockerContainersAction(agent, [], "stop")).rejects.toThrow("No containers selected");
    expect(ran).toEqual([]);
});
