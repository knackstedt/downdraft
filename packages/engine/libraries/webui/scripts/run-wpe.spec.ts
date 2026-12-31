// ============================================================================
// run-wpe.spec.ts — regression coverage for the WPE namespace wrapper.
// The wrapper exists to overlay WPE's hardcoded libexec paths, but it must not
// root-map the caller: descendants otherwise see uid-1000 host files as root
// (virtiofsd then exports root:root shares into VMs).
// ============================================================================

import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "run-wpe.sh");
const canUnshare = process.platform === "linux"
    && existsSync("/usr/lib/x86_64-linux-gnu")
    && spawnSync("unshare", ["-m", "--map-current-user", "--keep-caps", "true"], { stdio: "ignore" }).status === 0;

describe.skipIf(!canUnshare)("run-wpe namespace wrapper", () => {
    it("preserves the caller's uid/gid while exposing vendored libexec through the overlay", () => {
        const tmp = mkdtempSync(join(tmpdir(), "run-wpe-spec-"));
        try {
            const dist = join(tmp, "dist");
            mkdirSync(join(dist, "libexec", "wpe-webkit-2.0"), { recursive: true });
            mkdirSync(join(dist, "lib"), { recursive: true });
            mkdirSync(join(dist, "share"), { recursive: true });
            const wpeProcess = join(dist, "libexec", "wpe-webkit-2.0", "WPEWebProcess");
            writeFileSync(wpeProcess, "");
            chmodSync(wpeProcess, 0o755);
            const probe = join(tmp, "probe");
            writeFileSync(probe, "");

            const payload = [
                'printf "id=%s:%s\\n" "$(id -u)" "$(id -g)"',
                'printf "probe=%s\\n" "$(stat -c %u:%g "$PROBE")"',
                'test -x /usr/lib/x86_64-linux-gnu/wpe-webkit-2.0/WPEWebProcess && echo overlay=visible',
            ].join("; ");
            const r = spawnSync(SCRIPT, [dist, "sh", "-c", payload], {
                encoding: "utf8",
                env: { ...process.env, PROBE: probe },
            });
            expect(r.stderr).toBe("");
            expect(r.status).toBe(0);
            const uid = process.getuid?.();
            const gid = process.getgid?.();
            if (uid === undefined || gid === undefined) throw new Error("posix ids unavailable");
            const want = `${uid}:${gid}`;
            expect(r.stdout).toContain(`id=${want}`);
            expect(r.stdout).toContain(`probe=${want}`);
            expect(r.stdout).toContain("overlay=visible");
        } finally {
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
