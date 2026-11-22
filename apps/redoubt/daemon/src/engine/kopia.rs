//! engine/kopia.rs — EngineAdapter for kopia.
//!
//! One kopia config file per repository (`<data_dir>/kopia/<repo-id>.config`),
//! a shared cache dir, the repo password passed via KOPIA_PASSWORD env (never
//! argv). rclone-backed repos route through kopia's rclone provider, which
//! spawns `rclone serve webdav` internally — covering every rclone remote.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{bail, Context};
use serde::Deserialize;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::bins::{self, Tool};
use crate::config::{data_dir, RepoLocation, Repository};

use super::{EngineAdapter, FsEntry, MountHandle, SnapshotInfo};

pub struct KopiaAdapter {
    bin: PathBuf,
    rclone: Option<PathBuf>,
}

impl KopiaAdapter {
    pub fn new() -> anyhow::Result<Self> {
        let bin = bins::resolve(Tool::Kopia)
            .ok_or_else(|| anyhow::anyhow!("kopia binary not found — set REDOUBT_KOPIA_BIN or run bins.ensure"))?;
        Ok(Self { bin, rclone: bins::resolve(Tool::Rclone) })
    }

    /// When the binary wasn't resolvable at construction, retry (post-download).
    #[allow(dead_code)]
    pub fn available() -> bool {
        bins::resolve(Tool::Kopia).is_some()
    }
}

fn cfg_file(repo: &Repository) -> PathBuf {
    data_dir().join("kopia").join(format!("{}.config", repo.id))
}

fn cache_dir() -> PathBuf {
    data_dir().join("kopia-cache")
}

/// CLI args for the repository location, shared by create/connect/sync-to.
fn location_args(loc: &RepoLocation, verb: &str, rclone: &Option<PathBuf>) -> Vec<String> {
    match loc {
        RepoLocation::Filesystem { path } => vec!["filesystem".into(), format!("--path={path}")],
        RepoLocation::Rclone { remote, path } => {
            let mut v = vec![
                "rclone".into(),
                format!("--remote-path={remote}:{path}"),
            ];
            if let Some(bin) = rclone {
                v.push(format!("--rclone-exe={}", bin.display()));
            }
            // Always point at the daemon-managed rclone.conf — never the
            // user's default file.
            v.push(format!(
                "--rclone-args=--config={}",
                crate::rclone::config_path().display()
            ));
            let _ = verb;
            v
        }
    }
}

async fn run(bin: &Path, args: &[String], password: &str) -> anyhow::Result<String> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .env("KOPIA_PASSWORD", password)
        .env("KOPIA_CHECK_FOR_UPDATES", "0")
        .env("KOPIA_CACHE_DIRECTORY", cache_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().with_context(|| format!("spawning {}", bin.display()))?;
    let mut out = String::new();
    let mut err = String::new();
    if let Some(mut s) = child.stdout.take() {
        s.read_to_string(&mut out).await.ok();
    }
    if let Some(mut s) = child.stderr.take() {
        s.read_to_string(&mut err).await.ok();
    }
    let status = child.wait().await?;
    if !status.success() {
        let tail: Vec<&str> = err.trim().lines().collect();
        let msg = tail.last().copied().unwrap_or("unknown kopia error");
        bail!("kopia {}: {msg}", args.first().map(String::as_str).unwrap_or(""));
    }
    Ok(out)
}

/// Like `run`, but drains stderr as it arrives — kopia writes its progress
/// ticker there (\r- or \n-separated updates) while stdout holds the result.
/// `on_stderr_line` gets each line; the last ~30 are kept for error reports.
async fn run_streaming(
    bin: &Path,
    args: &[String],
    password: &str,
    mut on_stderr_line: impl FnMut(&str) + Send,
) -> anyhow::Result<String> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .env("KOPIA_PASSWORD", password)
        .env("KOPIA_CHECK_FOR_UPDATES", "0")
        .env("KOPIA_CACHE_DIRECTORY", cache_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().with_context(|| format!("spawning {}", bin.display()))?;
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut stderr = BufReader::new(child.stderr.take().unwrap());
    let mut out = String::new();
    let mut err_tail: std::collections::VecDeque<String> = std::collections::VecDeque::with_capacity(30);
    let mut out_buf = Vec::new();
    let mut err_raw = [0u8; 8192];
    let mut err_line = String::new();
    let (mut out_done, mut err_done) = (false, false);
    while !(out_done && err_done) {
        tokio::select! {
            n = stdout.read_until(b'\n', &mut out_buf), if !out_done => {
                match n {
                    Ok(0) | Err(_) => out_done = true,
                    Ok(_) => { out.push_str(&String::from_utf8_lossy(&out_buf)); out_buf.clear(); }
                }
            }
            r = stderr.read(&mut err_raw), if !err_done => {
                match r {
                    Ok(0) | Err(_) => err_done = true,
                    Ok(n) => {
                        err_line.push_str(&String::from_utf8_lossy(&err_raw[..n]));
                        while let Some(i) = err_line.find(|c| c == '\r' || c == '\n') {
                            let seg = err_line[..i].to_string();
                            err_line.drain(..=i);
                            if !seg.trim().is_empty() {
                                on_stderr_line(&seg);
                                if err_tail.len() >= 30 { err_tail.pop_front(); }
                                err_tail.push_back(seg);
                            }
                        }
                    }
                }
            }
        }
    }
    let status = child.wait().await?;
    if !status.success() {
        let msg = err_tail.back().map(String::as_str).unwrap_or("unknown kopia error");
        bail!("kopia {}: {msg}", args.first().map(String::as_str).unwrap_or(""));
    }
    Ok(out)
}

/// Parse a kopia stderr line for `estimated X (N%)` progress — returns the
/// fraction and the line as the message.
fn parse_progress_line(line: &str) -> Option<(f32, String)> {
    let trimmed = line.trim();
    if !(trimmed.contains("estimated") || trimmed.contains("uploaded")) {
        return None;
    }
    let open = trimmed.rfind('(')?;
    let close = trimmed[open..].find(')')? + open;
    let inner = trimmed[open + 1..close].trim_end_matches('%').trim();
    let pct: f32 = inner.parse().ok()?;
    Some((pct / 100.0, trimmed.to_string()))
}

fn base_args(repo: &Repository) -> Vec<String> {
    vec![
        format!("--config-file={}", cfg_file(repo).display()),
        "--disable-file-logging".into(),
    ]
}

// ── JSON shapes (kopia --json output) ──

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KSnapshot {
    id: String,
    source: KSource,
    #[serde(default)]
    start_time: String,
    #[serde(default)]
    end_time: String,
    #[serde(default)]
    root_entry: Option<KRoot>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KSource {
    #[serde(default)]
    host: String,
    #[serde(default)]
    user_name: String,
    path: String,
}

#[derive(Deserialize)]
struct KRoot {
    #[serde(default)]
    summ: Option<KSumm>,
}

#[derive(Deserialize)]
struct KSumm {
    #[serde(default)]
    size: u64,
    #[serde(default)]
    files: u64,
}

fn parse_time(s: &str) -> u64 {
    // RFC3339 → ms. Kopia stamps nanoseconds; chrono isn't a dep — parse via
    // a small hand-rolled path: strip to seconds + Z, use time crate? Keep it
    // dependency-free: jiff-free epoch parse via `date`-free math is brittle;
    // use time-rs? We have none — do a minimal parse.
    parse_rfc3339_ms(s).unwrap_or(0)
}

/// Minimal RFC3339 (…Z) → unix ms. Nonconforming input → None.
fn parse_rfc3339_ms(s: &str) -> Option<u64> {
    let s = s.trim();
    let (date, time) = s.split_once('T')?;
    let time = time.trim_end_matches('Z');
    let (hms, frac) = time.split_once('.').unwrap_or((time, ""));
    let mut d = date.split('-');
    let (y, m, day) = (
        d.next()?.parse::<i64>().ok()?,
        d.next()?.parse::<i64>().ok()?,
        d.next()?.parse::<u32>().ok()?,
    );
    let mut t = hms.split(':');
    let (hh, mm, ss) = (
        t.next()?.parse::<u32>().ok()?,
        t.next()?.parse::<u32>().ok()?,
        t.next()?.parse::<u32>().ok()?,
    );
    // days since epoch (civil → days, Howard Hinnant's algorithm)
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let secs = days * 86400 + hh as i64 * 3600 + mm as i64 * 60 + ss as i64;
    let frac_ms = frac
        .get(..3)
        .and_then(|f| f.parse::<u64>().ok())
        .map(|f| f * 10u64.pow(3 - frac.len().min(3) as u32))
        .unwrap_or(0);
    Some((secs * 1000 + frac_ms as i64) as u64)
}

impl From<KSnapshot> for SnapshotInfo {
    fn from(k: KSnapshot) -> Self {
        let (size, files) = k
            .root_entry
            .and_then(|r| r.summ)
            .map(|s| (s.size, s.files))
            .unwrap_or((0, 0));
        SnapshotInfo {
            id: k.id,
            source: k.source.path,
            host: k.source.host,
            user: k.source.user_name,
            start_time: parse_time(&k.start_time),
            end_time: parse_time(&k.end_time),
            size_bytes: size,
            file_count: files,
        }
    }
}

/// Parse `kopia ls -l` / `ls -r -l` output:
/// `drwxrwxr-x            9 2026-11-07 19:09:26 EST k1d2e…   sub/deep/`
/// `-rw-rw-r--            6 2026-11-07 18:49:39 EST 71e19…   f.txt`
/// Fields: perms size date time tz objid path… (paths may contain spaces).
fn parse_ls(text: &str) -> Vec<FsEntry> {
    let mut out = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() || (!t.starts_with('d') && !t.starts_with('-')) {
            continue;
        }
        let is_dir = t.starts_with('d');
        // First 6 fields are whitespace-separated; the rest is the path.
        let mut fields: Vec<&str> = Vec::new();
        let mut rest = t;
        for _ in 0..6 {
            let r = rest.trim_start();
            match r.find(char::is_whitespace) {
                Some(end) => {
                    fields.push(&r[..end]);
                    rest = &r[end..];
                }
                None => break,
            }
        }
        let path = rest.trim_start().trim_end_matches('/');
        if fields.len() < 6 || path.is_empty() {
            continue;
        }
        let size: u64 = fields[1].parse().unwrap_or(0);
        let mtime = parse_ls_datetime(fields[2], fields[3]);
        let name = path.rsplit('/').next().unwrap_or(path).to_string();
        out.push(FsEntry {
            name,
            path: path.to_string(),
            size,
            object_id: fields[5].to_string(),
            is_dir,
            mtime,
        });
    }
    out
}

/// `2026-11-07` + `18:49:39` → rough ms epoch (tz ignored — display only).
fn parse_ls_datetime(date: &str, time: &str) -> u64 {
    let d: Vec<i64> = date.split('-').filter_map(|p| p.parse().ok()).collect();
    let t: Vec<u64> = time.split(':').filter_map(|p| p.parse().ok()).collect();
    if d.len() < 3 || t.len() < 3 {
        return 0;
    }
    let (mut y, m, day) = (d[0], d[1], d[2]);
    if m <= 2 {
        y -= 1;
    }
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let days = era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468;
    (days.max(0) as u64) * 86_400_000 + (t[0] * 3600 + t[1] * 60 + t[2]) * 1000
}

#[async_trait::async_trait]
impl EngineAdapter for KopiaAdapter {
    async fn create_repository(&self, repo: &Repository, password: &str) -> anyhow::Result<()> {
        if let Some(dir) = cfg_file(repo).parent() {
            std::fs::create_dir_all(dir)?;
        }
        let mut args = base_args(repo);
        args.push("repository".into());
        args.push("create".into());
        args.extend(location_args(&repo.location, "create", &self.rclone));
        match run(&self.bin, &args, password).await {
            Ok(_) => Ok(()),
            // A repo already lives there — adopt it by connecting instead of
            // failing. The caller's keybox is authoritative: if `password`
            // doesn't match the existing repo the connect errors honestly.
            Err(e) if format!("{e}").contains("existing data") || format!("{e}").contains("invalid repository password") => {
                self.connect(repo, password).await
            }
            Err(e) => Err(e),
        }
    }

    async fn connect(&self, repo: &Repository, password: &str) -> anyhow::Result<()> {
        let mut args = base_args(repo);
        args.push("repository".into());
        args.push("connect".into());
        args.extend(location_args(&repo.location, "connect", &self.rclone));
        run(&self.bin, &args, password).await.map(|_| ())
    }

    async fn snapshot_create(
        &self,
        repo: &Repository,
        source: &str,
        password: &str,
        tags: &[(String, String)],
        ignore_patterns: &[String],
        progress: Option<&(dyn Fn(f32, String) + Send + Sync)>,
    ) -> anyhow::Result<SnapshotInfo> {
        // Kopia has no per-snapshot ignore flag — ignore rules live in the
        // per-source policy. Apply the profile's patterns first (idempotent;
        // they persist in the repo alongside .kopiaignore file support).
        if !ignore_patterns.is_empty() {
            let mut args = base_args(repo);
            args.extend(["policy".into(), "set".into(), source.into()]);
            for pat in ignore_patterns {
                args.push(format!("--add-ignore={pat}"));
            }
            run(&self.bin, &args, password).await?;
        }
        let mut args = base_args(repo);
        args.push("snapshot".into());
        args.push("create".into());
        args.push("--json".into());
        // Progress ticks are TTY-gated by default — our stderr is a pipe, so
        // force them on or the parse below never sees a line.
        args.push("--progress".into());
        for (k, v) in tags {
            args.push(format!("--tags={k}:{v}"));
        }
        args.push(source.into());
        let out = match progress {
            Some(cb) => {
                let mut last_bucket = -1i32;
                run_streaming(&self.bin, &args, password, |line| {
                    if let Some((frac, msg)) = parse_progress_line(line) {
                        // Throttle: kopia ticks ~1/s; only report whole
                        // percents so job.progress events stay cheap.
                        let bucket = (frac * 100.0) as i32;
                        if bucket != last_bucket {
                            last_bucket = bucket;
                            cb(frac, msg);
                        }
                    }
                })
                .await?
            }
            None => run(&self.bin, &args, password).await?,
        };
        // --json emits one manifest object; logs may precede it — take the
        // last line that parses as a manifest.
        let mut last_err = anyhow::anyhow!("no snapshot manifest in kopia output");
        for line in out.lines() {
            if let Ok(snap) = serde_json::from_str::<KSnapshot>(line) {
                return Ok(snap.into());
            }
            if line.trim_start().starts_with('{') {
                last_err = anyhow::anyhow!("unparseable manifest line");
            }
        }
        Err(last_err)
    }

    async fn snapshot_list(&self, repo: &Repository, password: &str) -> anyhow::Result<Vec<SnapshotInfo>> {
        let mut args = base_args(repo);
        args.extend(["snapshot".into(), "list".into(), "-a".into(), "--json".into()]);
        let out = run(&self.bin, &args, password).await?;
        let snaps: Vec<KSnapshot> = serde_json::from_str(out.trim())
            .with_context(|| format!("parsing snapshot list: {}", &out[..out.len().min(200)]))?;
        Ok(snaps.into_iter().map(Into::into).collect())
    }

    async fn snapshot_delete(&self, repo: &Repository, snap_id: &str, password: &str) -> anyhow::Result<()> {
        let mut args = base_args(repo);
        args.extend(["snapshot".into(), "delete".into(), snap_id.into(), "--delete".into()]);
        run(&self.bin, &args, password).await.map(|_| ())
    }

    async fn restore(&self, repo: &Repository, snap_ref: &str, target: &str, password: &str) -> anyhow::Result<()> {
        std::fs::create_dir_all(target)?;
        let mut args = base_args(repo);
        args.extend(["restore".into(), snap_ref.into(), target.into()]);
        run(&self.bin, &args, password).await.map(|_| ())
    }

    async fn repository_status(&self, repo: &Repository, password: &str) -> anyhow::Result<String> {
        let mut args = base_args(repo);
        args.extend(["repository".into(), "status".into()]);
        run(&self.bin, &args, password).await
    }

    async fn browse(&self, repo: &Repository, object_id: &str, password: &str) -> anyhow::Result<Vec<FsEntry>> {
        let mut args = base_args(repo);
        args.extend(["ls".into(), "-l".into(), object_id.into()]);
        Ok(parse_ls(&run(&self.bin, &args, password).await?))
    }

    async fn catalog_dump(&self, repo: &Repository, snapshot_id: &str, password: &str) -> anyhow::Result<Vec<FsEntry>> {
        let mut args = base_args(repo);
        args.extend(["ls".into(), "-r".into(), "-l".into(), snapshot_id.into()]);
        Ok(parse_ls(&run(&self.bin, &args, password).await?))
    }

    async fn restore_object(&self, repo: &Repository, object_id: &str, target_dir: &Path, password: &str) -> anyhow::Result<()> {
        std::fs::create_dir_all(target_dir)?;
        let mut args = base_args(repo);
        args.extend(["restore".into(), object_id.into(), target_dir.to_string_lossy().into_owned()]);
        run(&self.bin, &args, password).await.map(|_| ())
    }

    async fn maintenance(&self, repo: &Repository, password: &str) -> anyhow::Result<()> {
        let mut args = base_args(repo);
        args.extend(["maintenance".into(), "run".into()]);
        run(&self.bin, &args, password).await.map(|_| ())
    }

    async fn sync_to(&self, repo: &Repository, dest: &RepoLocation, password: &str) -> anyhow::Result<()> {
        let mut args = base_args(repo);
        args.push("repository".into());
        args.push("sync-to".into());
        args.extend(location_args(dest, "sync-to", &self.rclone));
        run(&self.bin, &args, password).await.map(|_| ())
    }

    async fn mount(&self, repo: &Repository, dir: &Path, password: &str) -> anyhow::Result<MountHandle> {
        std::fs::create_dir_all(dir)?;
        let mut args = base_args(repo);
        args.extend(["mount".into(), "all".into(), dir.to_string_lossy().into_owned()]);
        let mut cmd = Command::new(&self.bin);
        cmd.args(&args)
            .env("KOPIA_PASSWORD", password)
            .env("KOPIA_CHECK_FOR_UPDATES", "0")
            .env("KOPIA_CACHE_DIRECTORY", cache_dir())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let child = cmd.spawn().context("spawning kopia mount")?;
        Ok(MountHandle { child, dir: dir.to_path_buf() })
    }
}
