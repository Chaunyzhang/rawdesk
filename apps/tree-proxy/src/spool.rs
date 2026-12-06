//! Segment names are their first sequence. Each record covers the sequence,
//! flags, length and payload with a CRC. No per-frame index or payload cache.
#[path = "mcp.rs"]
pub mod mcp;

use crate::{invalid, same_tree, slot, tree::*};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    time::Instant,
};

pub const DEFAULT_DISK_BYTES: u64 = 1 << 30;
pub const FRAGMENT_BYTES: usize = 64 << 10;
const SEGMENT_BYTES: u64 = 1 << 20;
const HEADER: usize = 17;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InstanceConfig {
    pub tree_unconfirmed_bytes: Option<u64>,
}

impl InstanceConfig {
    pub fn read(path: &Path) -> io::Result<Self> {
        match File::open(path) {
            Ok(file) => Ok(serde_json::from_reader(file)?),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e),
        }
    }

    fn limit(&self) -> io::Result<u64> {
        let limit = self.tree_unconfirmed_bytes.unwrap_or(DEFAULT_DISK_BYTES);
        if limit <= HEADER as u64 {
            return Err(invalid("segment quota cannot fit one record"));
        }
        Ok(limit)
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Checkpoint {
    tree: TreeRef,
    next: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote_origin: Option<RemoteRoundRef>,
    #[serde(default)]
    host_confirmed_through: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local_archive_through: Option<i64>,
    positions: [StreamPosition; 3],
}

struct Segment {
    first: i64,
    last: i64, // last validated record, including for a torn segment
    bytes: u64,
}

/// Charge encoded record bytes, including their headers. Reclaim only whole segments.
struct DiskBudget {
    used: u64,
    limit: u64,
    pipe: PipeWait,
}

/// Relative to this tree's monotonic origin. Keep the latest pair and a counter
/// so an observer can distinguish an uninterrupted wait from stop/resume/stop.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PipeWait {
    pub waits: u64,
    pub resumes: u64,
    pub stopped_us: Option<u64>,
    pub resumed_us: Option<u64>,
    pub stopped_bytes: Option<u64>,
}

impl DiskBudget {
    fn read_capacity(&self) -> usize {
        self.limit
            .saturating_sub(self.used + HEADER as u64)
            .min(FRAGMENT_BYTES as u64) as usize
    }

    fn check_space(&self, bytes: u64) -> io::Result<()> {
        if bytes > self.limit.saturating_sub(self.used) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        Ok(())
    }

    fn charge(&mut self, bytes: u64) {
        self.used += bytes;
    }
    fn reclaim(&mut self, bytes: u64) {
        self.used -= bytes;
    }
}

// Both streams reserve on the same counter before consuming bytes. Releasing
// either a segment or an incomplete upload wakes the blocked pipe reader.
struct TreeQuota {
    budget: Mutex<DiskBudget>,
    available: Condvar,
    origin: Instant,
}

struct Reservation {
    disk: Arc<TreeQuota>,
    bytes: u64,
}

impl Reservation {
    fn new(disk: &Arc<TreeQuota>) -> Self {
        Self {
            disk: disk.clone(),
            bytes: 0,
        }
    }

    fn grow(&mut self, bytes: u64) -> io::Result<()> {
        let mut budget = self.disk.budget.lock().unwrap();
        budget.check_space(bytes)?;
        budget.charge(bytes);
        self.bytes += bytes;
        Ok(())
    }

    // Transfer ownership of these bytes to a published segment.
    fn commit(&mut self, bytes: u64) {
        self.bytes -= bytes;
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.disk.release(self.bytes);
    }
}

impl TreeQuota {
    fn release(&self, bytes: u64) {
        if bytes > 0 {
            self.budget.lock().unwrap().reclaim(bytes);
            self.available.notify_all();
        }
    }

    fn reserve_pipe(self: &Arc<Self>, max: usize) -> (Reservation, usize) {
        let mut budget = self.budget.lock().unwrap();
        if budget.read_capacity() == 0 {
            budget.pipe.waits += 1;
            budget.pipe.stopped_us = Some(self.origin.elapsed().as_micros() as u64);
            budget.pipe.stopped_bytes = Some(budget.used);
            budget = self
                .available
                .wait_while(budget, |b| b.read_capacity() == 0)
                .unwrap();
            budget.pipe.resumes += 1;
            budget.pipe.resumed_us = Some(self.origin.elapsed().as_micros() as u64);
        }
        let capacity = max.min(budget.read_capacity());
        let bytes = (HEADER + capacity) as u64;
        budget.charge(bytes);
        (
            Reservation {
                disk: self.clone(),
                bytes,
            },
            capacity,
        )
    }
}

pub struct Spool {
    dir: PathBuf,
    state: Checkpoint,
    segments: VecDeque<Segment>,
    // Only torn files need a byte boundary in addition to their validated sequence range.
    valid_prefix: BTreeMap<i64, u64>,
    active: Option<File>,
    disk: Arc<TreeQuota>,
}

fn segment_path(dir: &Path, first: i64) -> PathBuf {
    dir.join(format!("{first:016x}.seg"))
}

pub struct Fragment {
    pub sequence: i64,
    pub stream: TreeOutputStream,
    pub continued: bool,
    pub bytes: Vec<u8>,
}

impl Fragment {
    pub fn into_frame(self, header: FrameHeader, tree: TreeRef) -> TreeOutput {
        use base64::{engine::general_purpose::STANDARD, Engine};
        TreeOutput {
            header,
            tree,
            kind: TreeOutputKind::TreeOutput,
            sequence: self.sequence,
            continued: self.continued,
            stream: self.stream,
            bytes_base64: STANDARD.encode(self.bytes),
        }
    }
}

fn crc(prefix: &[u8], bytes: &[u8]) -> u32 {
    let mut h = crc32fast::Hasher::new();
    h.update(prefix);
    h.update(bytes);
    h.finalize()
}

fn write_record(file: &mut File, sequence: i64, flags: u8, bytes: &[u8]) -> io::Result<()> {
    let mut h = [0; HEADER];
    h[..8].copy_from_slice(&sequence.to_le_bytes());
    h[8..12].copy_from_slice(&(bytes.len() as u32).to_le_bytes());
    h[12] = flags;
    let sum = crc(&h[..13], bytes);
    h[13..].copy_from_slice(&sum.to_le_bytes());
    file.write_all(&h)?;
    file.write_all(bytes)
}

fn decode_record(file: &mut File) -> io::Result<Fragment> {
    let mut h = [0; HEADER];
    file.read_exact(&mut h)?;
    let sequence = i64::from_le_bytes(h[..8].try_into().unwrap());
    let length = u32::from_le_bytes(h[8..12].try_into().unwrap()) as usize;
    if length > FRAGMENT_BYTES || h[12] > 3 {
        return Err(invalid(format!("invalid segment record at {sequence}")));
    }
    let mut bytes = vec![0; length];
    file.read_exact(&mut bytes)?;
    if crc(&h[..13], &bytes).to_le_bytes() != h[13..] {
        return Err(invalid(format!("segment checksum at {sequence}")));
    }
    Ok(Fragment {
        sequence,
        bytes,
        continued: h[12] & 2 != 0,
        stream: if h[12] & 1 == 0 {
            TreeOutputStream::Stdout
        } else {
            TreeOutputStream::Stderr
        },
    })
}

fn read_record(file: &mut File, expected: i64) -> io::Result<Fragment> {
    let frame = decode_record(file)?;
    if frame.sequence != expected {
        return Err(invalid(format!("invalid segment record at {expected}")));
    }
    Ok(frame)
}

/// A replay connection retains one offset and reads forward, even within a large segment.
#[derive(Default)]
pub struct Cursor {
    segment: i64,
    next: i64,
    offset: u64,
}

struct ReplaySegment {
    first: i64,
    path: PathBuf,
}

impl ReplaySegment {
    fn read(&self, seq: i64, cursor: &mut Cursor) -> io::Result<Fragment> {
        let mut file = File::open(&self.path)?;
        if cursor.segment != self.first || seq < cursor.next {
            *cursor = Cursor {
                segment: self.first,
                next: self.first,
                offset: 0,
            };
        }
        file.seek(SeekFrom::Start(cursor.offset))?;
        loop {
            let frame = read_record(&mut file, cursor.next)?;
            cursor.offset = file.stream_position()?;
            cursor.next += 1;
            if frame.sequence == seq {
                return Ok(frame);
            }
        }
    }
}

// On Windows sync_all on the written file invokes FlushFileBuffers.
pub(crate) fn sync_dir(_dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(_dir)?.sync_all()?;
    Ok(())
}

impl Spool {
    /// dir belongs exclusively to this launch and tree generation.
    pub fn open(dir: &Path, tree: TreeRef, config: &InstanceConfig) -> io::Result<Self> {
        Self::open_owned(dir, tree, config, None)
    }

    pub fn open_owned(
        dir: &Path,
        tree: TreeRef,
        config: &InstanceConfig,
        origin: Option<RemoteRoundRef>,
    ) -> io::Result<Self> {
        let disk = Arc::new(TreeQuota {
            budget: Mutex::new(DiskBudget {
                used: mcp::recover_usage(dir)?,
                limit: config.limit()?,
                pipe: PipeWait::default(),
            }),
            available: Condvar::new(),
            origin: Instant::now(),
        });
        Self::open_stream(dir, tree, disk, StreamPositionStream::RawOutput, origin)
    }

    fn open_stream(
        dir: &Path,
        tree: TreeRef,
        disk: Arc<TreeQuota>,
        stream: StreamPositionStream,
        origin: Option<RemoteRoundRef>,
    ) -> io::Result<Self> {
        let mcp = matches!(stream, StreamPositionStream::McpRequest);
        fs::create_dir_all(dir)?;
        let state = match File::open(dir.join("position.json")) {
            Ok(file) => {
                let mut saved: Checkpoint = serde_json::from_reader(file)?;
                if !same_tree(&saved.tree, &tree) {
                    return Err(invalid("tree identity mismatch"));
                }
                if let Some(owner) = &origin {
                    if let Some(old) = &saved.remote_origin {
                        if serde_json::to_value(old)? != serde_json::to_value(owner)? {
                            return Err(invalid("remote spool owner changed"));
                        }
                    }
                    saved.remote_origin = origin.clone();
                }
                if !mcp {
                    if let Some(local) = saved.local_archive_through {
                        saved.positions[slot(&Consumer::Archive)].contiguous_through = local;
                    }
                }
                saved
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Checkpoint {
                tree,
                remote_origin: origin,
                host_confirmed_through: 0,
                local_archive_through: None,
                next: 1,
                positions: [Consumer::Engine, Consumer::DriverHost, Consumer::Archive].map(
                    |consumer| StreamPosition {
                        consumer,
                        stream: stream.clone(),
                        contiguous_through: 0,
                        gaps: vec![],
                    },
                ),
            },
            Err(e) => return Err(e),
        };
        let mut starts = vec![];
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path.extension().is_some_and(|e| e == "seg") {
                let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
                starts.push(
                    i64::from_str_radix(stem, 16).map_err(|_| invalid("invalid segment name"))?,
                );
            }
        }
        starts.sort_unstable();
        let mut s = Self {
            dir: dir.into(),
            state,
            segments: VecDeque::new(),
            valid_prefix: BTreeMap::new(),
            active: None,
            disk,
        };
        for first in starts {
            let mut file = File::open(segment_path(dir, first))?;
            let bytes = file.metadata()?.len();
            let mut next = first;
            loop {
                let start = file.stream_position()?;
                if start >= bytes && !(mcp && next == first) {
                    break;
                }
                let record = if mcp {
                    mcp::read_request(&mut file, next, &mut io::sink())
                } else {
                    read_record(&mut file, next).map(|_| ())
                };
                match record {
                    Ok(_) => next += 1,
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::UnexpectedEof | io::ErrorKind::InvalidData
                        ) =>
                    {
                        s.valid_prefix.insert(first, start);
                        s.state.next = s.state.next.max(next + 1);
                        break;
                    }
                    Err(e) => return Err(e),
                }
            }
            s.state.next = s.state.next.max(next);
            s.segments.push_back(Segment {
                first,
                last: next - 1,
                bytes,
            });
            if !mcp {
                s.disk.budget.lock().unwrap().charge(bytes);
            }
        }
        s.checkpoint()?;
        s.collect()?;
        Ok(s)
    }

    fn checkpoint(&self) -> io::Result<()> {
        let tmp = self.dir.join("position.tmp");
        let mut file = File::create(&tmp)?;
        let mut saved = self.state.clone();
        if saved.remote_origin.is_some() {
            let archive = &mut saved.positions[slot(&Consumer::Archive)];
            saved.local_archive_through = Some(
                archive
                    .contiguous_through
                    .max(saved.local_archive_through.unwrap_or(0)),
            );
            archive.contiguous_through =
                archive.contiguous_through.min(saved.host_confirmed_through);
        }
        serde_json::to_writer(&mut file, &saved)?;
        file.sync_all()?;
        drop(file);
        fs::rename(tmp, self.dir.join("position.json"))?;
        sync_dir(&self.dir)
    }

    pub fn tree(&self) -> &TreeRef {
        &self.state.tree
    }
    pub fn unconfirmed_bytes(&self) -> u64 {
        self.disk.budget.lock().unwrap().used
    }
    pub fn read_capacity(&self) -> usize {
        self.disk.budget.lock().unwrap().read_capacity()
    }

    /// Called at a round boundary and before changing segment identity.
    pub fn seal(&mut self) -> io::Result<()> {
        if let Some(f) = &self.active {
            f.sync_all()?;
            self.checkpoint()?;
            self.active = None;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn append(
        &mut self,
        stream: &TreeOutputStream,
        continued: bool,
        bytes: &[u8],
    ) -> io::Result<()> {
        let mut reserved = Reservation::new(&self.disk);
        reserved.grow((HEADER + bytes.len()) as u64)?;
        self.append_reserved(stream, continued, bytes, &mut reserved)
    }

    fn append_reserved(
        &mut self,
        stream: &TreeOutputStream,
        continued: bool,
        bytes: &[u8],
        reserved: &mut Reservation,
    ) -> io::Result<()> {
        let size = (HEADER + bytes.len()) as u64;
        if bytes.len() > FRAGMENT_BYTES {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        if self.active.is_some() && self.segments.back().unwrap().bytes + size > SEGMENT_BYTES {
            self.seal()?;
        }
        let seq = self.state.next;
        if self.active.is_none() {
            let f = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(segment_path(&self.dir, seq))?;
            self.active = Some(f);
            self.segments.push_back(Segment {
                first: seq,
                last: seq - 1,
                bytes: 0,
            });
        }
        let flags =
            u8::from(matches!(stream, TreeOutputStream::Stderr)) | (u8::from(continued) << 1);
        write_record(self.active.as_mut().unwrap(), seq, flags, bytes)?;
        let tail = self.segments.back_mut().unwrap();
        tail.last = seq;
        tail.bytes += size;
        reserved.commit(size);
        self.state.next += 1;
        Ok(())
    }

    /// A pipe read has consumed bytes which could not be recorded. Never reuse its number.
    pub(crate) fn record_loss(&mut self) -> io::Result<()> {
        self.state.next += 1;
        self.active = None;
        if let Some(tail) = self.segments.back_mut() {
            let len = fs::metadata(segment_path(&self.dir, tail.first))?.len();
            let mut budget = self.disk.budget.lock().unwrap();
            if len > tail.bytes {
                self.valid_prefix.entry(tail.first).or_insert(tail.bytes);
            }
            budget.reclaim(tail.bytes);
            budget.charge(len);
            tail.bytes = len;
        }
        self.checkpoint()
    }

    fn locate(&self, seq: i64) -> io::Result<Option<ReplaySegment>> {
        if seq >= self.state.next {
            return Ok(None);
        }
        let index = self.segments.partition_point(|s| s.first <= seq);
        let segment = index
            .checked_sub(1)
            .map(|i| &self.segments[i])
            .filter(|s| seq <= s.last)
            .ok_or_else(|| invalid(format!("sequence {seq} is unavailable")))?;
        Ok(Some(ReplaySegment {
            first: segment.first,
            path: segment_path(&self.dir, segment.first),
        }))
    }

    pub fn read(&self, seq: i64, cursor: &mut Cursor) -> io::Result<Option<Fragment>> {
        self.locate(seq)?
            .map(|segment| segment.read(seq, cursor))
            .transpose()
    }

    fn missing(&self, through: i64) -> Vec<SequenceGap> {
        let mut next = through + 1;
        let mut gaps = vec![];
        for s in &self.segments {
            if s.first > next {
                gaps.push(SequenceGap {
                    first: next,
                    last: s.first - 1,
                });
            }
            next = next.max(s.last + 1).max(s.first);
        }
        if next < self.state.next {
            gaps.push(SequenceGap {
                first: next,
                last: self.state.next - 1,
            });
        }
        gaps
    }

    pub fn positions(&self) -> [StreamPosition; 3] {
        self.state.positions.clone().map(|mut p| {
            p.gaps.extend(self.missing(p.contiguous_through));
            p.gaps.sort_by_key(|g| g.first);
            let mut merged: Vec<SequenceGap> = Vec::new();
            for g in p.gaps {
                if let Some(last) = merged.last_mut().filter(|last| g.first <= last.last + 1) {
                    last.last = last.last.max(g.last);
                } else {
                    merged.push(g);
                }
            }
            p.gaps = merged;
            p
        })
    }

    pub(crate) fn acknowledge(&mut self, p: &StreamPosition) -> io::Result<()> {
        let i = slot(&p.consumer);
        let through = p.contiguous_through;
        let old = self.state.positions[i].contiguous_through;
        if std::mem::discriminant(&p.stream)
            != std::mem::discriminant(&self.state.positions[i].stream)
            || through < old
            || through >= self.state.next
            || p.gaps
                .iter()
                .any(|g| g.first <= through || g.last < g.first || g.last >= self.state.next)
            || self.missing(old).iter().any(|g| g.first <= through)
        {
            return Err(invalid(match self.state.positions[i].stream {
                StreamPositionStream::RawOutput => "acknowledgement outside contiguous raw output",
                StreamPositionStream::McpRequest => {
                    "acknowledgement outside contiguous MCP requests"
                }
            }));
        }
        self.state.positions[i] = p.clone();
        if self.state.remote_origin.is_some() {
            if matches!(
                (&p.stream, &p.consumer),
                (StreamPositionStream::McpRequest, Consumer::Archive)
            ) {
                self.state.local_archive_through =
                    Some(through.max(self.state.local_archive_through.unwrap_or(0)));
                self.state.positions[i].contiguous_through =
                    through.min(self.state.host_confirmed_through);
            }
            if !matches!(p.consumer, Consumer::DriverHost) {
                self.checkpoint()?;
            }
        }
        self.collect()
    }

    fn confirm_remote(&mut self, ack: &RemoteArchiveAck) -> io::Result<()> {
        let origin = self
            .state
            .remote_origin
            .as_ref()
            .ok_or_else(|| invalid("local spool"))?;
        let through = ack.contiguous_through;
        if !matches!(
            (&self.state.positions[0].stream, &ack.stream),
            (StreamPositionStream::RawOutput, RemoteStream::RawOutput)
                | (StreamPositionStream::McpRequest, RemoteStream::McpRequest)
        ) || serde_json::to_value(origin)? != serde_json::to_value(&ack.origin)?
            || through < self.state.host_confirmed_through
            || through >= self.state.next
            || ack.commit_sequence < 1
            || ack.gaps.first().is_some_and(|g| g.first != through + 1)
            || ack
                .gaps
                .iter()
                .any(|g| g.last < g.first || g.last >= self.state.next)
            || ack
                .gaps
                .windows(2)
                .any(|w| w[1].first <= w[0].last.saturating_add(1))
            || self
                .missing(self.state.host_confirmed_through)
                .iter()
                .any(|g| g.first <= through)
        {
            return Err(invalid(
                "host confirmation outside contiguous produced prefix",
            ));
        }
        self.state.host_confirmed_through = through;
        if matches!(ack.stream, RemoteStream::McpRequest) {
            let archive = &mut self.state.positions[slot(&Consumer::Archive)];
            archive.contiguous_through = self
                .state
                .local_archive_through
                .unwrap_or(archive.contiguous_through)
                .min(through);
        }
        self.checkpoint()?;
        self.collect()
    }

    fn collect(&mut self) -> io::Result<()> {
        let through = self
            .state
            .positions
            .iter()
            .filter(|p| {
                !matches!(
                    (&p.stream, &p.consumer),
                    (StreamPositionStream::McpRequest, Consumer::DriverHost)
                )
            })
            .map(|p| p.contiguous_through)
            .min()
            .unwrap();
        let through = if self.state.remote_origin.is_some() {
            through.min(self.state.host_confirmed_through)
        } else {
            through
        };
        let count = self
            .segments
            .partition_point(|s| s.first <= through && s.last <= through);
        if count == 0 {
            return Ok(());
        }
        // Persist the prefix once before unlinking any of this batch. Sealing
        // the active tail already writes the same checkpoint.
        if count == self.segments.len() && self.active.is_some() {
            self.seal()?;
        } else {
            self.checkpoint()?;
        }
        for _ in 0..count {
            let seg = &self.segments[0];
            fs::remove_file(segment_path(&self.dir, seg.first))?;
            self.valid_prefix.remove(&seg.first);
            self.disk.release(self.segments.pop_front().unwrap().bytes);
        }
        Ok(())
    }
}

use std::sync::{Arc, Condvar, Mutex, RwLock};

struct Live {
    sealed_resume: u64,
    spool: Spool,
    closed: bool,
}

/// One capture worker owns both read descriptors. Replay and credit changes wake it;
/// neither a slow socket write nor a wait for pipe readiness holds this lock.
pub struct RawOutput {
    live: Mutex<Live>,
    changed: Condvar,
    status: RwLock<[StreamPosition; 3]>,
    disk: Arc<TreeQuota>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedRange {
    pub first: i64,
    pub last: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_bytes: Option<u64>,
}

#[derive(Serialize)]
pub struct ArchiveSnapshot {
    #[serde(rename = "pipeWait")]
    pub pipe_wait: PipeWait,
    #[serde(rename = "quotaBytes")]
    pub quota_bytes: u64,
    pub tree: TreeRef,
    pub positions: [StreamPosition; 3],
    pub segments: Vec<SealedRange>,
    /// Missing at the source, as distinct from a consumer's outstanding replay request.
    pub gaps: Vec<SequenceGap>,
}

impl RawOutput {
    pub fn new(spool: Spool) -> Self {
        Self {
            status: RwLock::new(spool.positions()),
            disk: spool.disk.clone(),
            live: Mutex::new(Live {
                sealed_resume: 0,
                spool,
                closed: false,
            }),
            changed: Condvar::new(),
        }
    }

    pub fn positions(&self) -> [StreamPosition; 3] {
        self.status.read().unwrap().clone()
    }
    pub fn unconfirmed_bytes(&self) -> u64 {
        self.disk.budget.lock().unwrap().used
    }

    pub fn confirm_remote(&self, ack: &RemoteArchiveAck) -> io::Result<()> {
        let mut live = self.live.lock().unwrap();
        live.spool.confirm_remote(ack)?;
        *self.status.write().unwrap() = live.spool.positions();
        self.changed.notify_all();
        Ok(())
    }

    pub fn seal(&self) -> io::Result<()> {
        self.live.lock().unwrap().spool.seal()
    }

    /// Return true if the capture loop still has an idle seal to retry.
    pub(crate) fn retry_idle_seal(&self) -> bool {
        let mut live = self.live.lock().unwrap();
        let resumes = self.disk.budget.lock().unwrap().pipe.resumes;
        if live.sealed_resume == resumes {
            return false;
        }
        if let Err(error) = live.spool.seal() {
            eprintln!("Seal resumed output: {error}");
            return true;
        }
        live.sealed_resume = resumes;
        false
    }

    pub fn archive_snapshot(&self, seal: bool) -> io::Result<ArchiveSnapshot> {
        let mut live = self.live.lock().unwrap();
        let spool = &mut live.spool;
        if seal {
            spool.seal()?;
        }
        let sealed_count = spool.segments.len() - usize::from(spool.active.is_some());
        let segments = spool
            .segments
            .iter()
            .take(sealed_count)
            .filter(|s| s.first <= s.last)
            .map(|s| SealedRange {
                first: s.first,
                last: s.last,
                valid_bytes: spool.valid_prefix.get(&s.first).copied(),
            })
            .collect();
        let (pipe_wait, quota_bytes) = {
            let budget = self.disk.budget.lock().unwrap();
            (budget.pipe.clone(), budget.limit)
        };
        Ok(ArchiveSnapshot {
            pipe_wait,
            quota_bytes,
            tree: spool.tree().clone(),
            positions: spool.positions(),
            gaps: spool.missing(
                spool
                    .state
                    .positions
                    .iter()
                    .map(|p| p.contiguous_through)
                    .min()
                    .unwrap(),
            ),
            segments,
        })
    }

    pub(crate) fn capture(
        &self,
        pipe: &mut impl Read,
        stream: &TreeOutputStream,
        buf: &mut [u8],
        continued: &mut bool,
    ) -> io::Result<bool> {
        let (mut reserved, capacity) = self.disk.reserve_pipe(buf.len());
        let mut live = self.live.lock().unwrap();
        let n = pipe.read(&mut buf[..capacity])?;
        if n > 0 || *continued {
            let unused = (capacity - n) as u64;
            reserved.bytes -= unused;
            reserved.disk.release(unused);
            // An unterminated final line ends with an empty, non-continuing fragment at EOF.
            *continued = n > 0 && buf[n - 1] != b'\n';
            if live
                .spool
                .append_reserved(stream, *continued, &buf[..n], &mut reserved)
                .is_err()
            {
                // The gap remains visible in memory even if the disk also refuses
                // its checkpoint. A later checkpoint includes the advanced sequence.
                let _ = live.spool.record_loss();
                *self.status.write().unwrap() = live.spool.positions();
            } else if live.spool.read_capacity() == 0 {
                // Keep the descriptors under backpressure if syncing the full tail
                // fails. The tail stays active for the next seal or reclamation.
                let _ = live.spool.seal();
            }

            self.changed.notify_all();
        }
        Ok(n > 0)
    }

    pub(crate) fn finish(&self) -> io::Result<()> {
        let mut live = self.live.lock().unwrap();
        live.closed = true;
        self.changed.notify_all();
        live.spool.seal()
    }

    pub(crate) fn ack(&self, p: &StreamPosition) -> io::Result<()> {
        let mut live = self.live.lock().unwrap();
        let result = live.spool.acknowledge(p);
        *self.status.write().unwrap() = live.spool.positions();

        self.changed.notify_all();
        result
    }

    pub(crate) fn next(
        &self,
        seq: i64,
        cursor: &mut Cursor,
        current: impl Fn() -> bool,
    ) -> io::Result<Option<Fragment>> {
        let mut live = self.live.lock().unwrap();
        loop {
            if !current() {
                return Err(invalid("WRITE_CONFLICT"));
            }
            if let Some(segment) = live.spool.locate(seq)? {
                drop(live);
                return segment.read(seq, cursor).map(Some);
            }
            if live.closed {
                return Ok(None);
            }
            live = self.changed.wait(live).unwrap();
        }
    }

    pub(crate) fn wake_readers(&self) {
        let _live = self.live.lock().unwrap();
        self.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_ack() -> RemoteArchiveAck {
        let wire: serde_json::Value = serde_json::from_str(include_str!(
            "../../../packages/contracts/test/stage-3/task-1b/wire.json"
        ))
        .unwrap();
        serde_json::from_value(wire["archiveAck"].clone()).unwrap()
    }

    struct TestDir(PathBuf);
    impl TestDir {
        fn new(name: &str) -> Self {
            Self(std::env::temp_dir().join(format!("rawdesk-{name}-{}", std::process::id())))
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn remote_confirmations_reclaim_only_a_produced_contiguous_prefix() -> io::Result<()> {
        for mcp in [false, true] {
            let dir = TestDir::new(if mcp { "mcp-confirm" } else { "raw-confirm" });
            let folder = if mcp {
                dir.0.join("mcp")
            } else {
                dir.0.clone()
            };
            fs::create_dir_all(&folder)?;
            for seq in [1, 3] {
                write_record(&mut File::create(segment_path(&folder, seq))?, seq, 0, b"x")?;
            }
            let mut ack = sample_ack();
            let tree = ack.origin.tree.clone();
            let open = || {
                Spool::open_owned(
                    &dir.0,
                    tree.clone(),
                    &InstanceConfig::default(),
                    Some(sample_ack().origin),
                )
            };
            let mut spool = open()?;
            if mcp {
                spool = Spool::open_stream(
                    &folder,
                    tree.clone(),
                    spool.disk.clone(),
                    StreamPositionStream::McpRequest,
                    Some(ack.origin.clone()),
                )?;
                ack.stream = RemoteStream::McpRequest;
            }
            for mut position in spool.positions() {
                if mcp && matches!(position.consumer, Consumer::DriverHost) {
                    continue;
                }
                position.contiguous_through = 1;
                spool.acknowledge(&position)?;
            }
            assert!(segment_path(&folder, 1).exists());
            for through in [3, 4] {
                ack.contiguous_through = through;
                ack.gaps.clear();
                assert!(spool.confirm_remote(&ack).is_err());
            }
            ack.contiguous_through = 1;
            spool.confirm_remote(&ack)?;
            assert!(!segment_path(&folder, 1).exists());
            assert!(segment_path(&folder, 3).exists());
            drop(spool);
            let saved: Checkpoint =
                serde_json::from_reader(File::open(folder.join("position.json"))?)?;
            assert_eq!(saved.host_confirmed_through, 1);
            assert_eq!(
                saved.positions[slot(&Consumer::Archive)].contiguous_through,
                1
            );
            let raw = open()?;
            let reopened = if mcp {
                Spool::open_stream(
                    &folder,
                    tree.clone(),
                    raw.disk.clone(),
                    StreamPositionStream::McpRequest,
                    Some(ack.origin.clone()),
                )?
            } else {
                raw
            };
            assert_eq!(reopened.state.host_confirmed_through, 1);
            assert_eq!(reopened.unconfirmed_bytes(), (HEADER + 1) as u64);
        }
        Ok(())
    }

    #[test]
    fn older_reader_keeps_local_archive_ahead_of_host_receipt() -> io::Result<()> {
        let dir = TestDir::new("rollback-confirm");
        let ack = sample_ack();
        let config = InstanceConfig::default();
        let tree = ack.origin.tree.clone();
        let mut spool = Spool::open_owned(&dir.0, tree.clone(), &config, Some(ack.origin))?;
        spool.append(&TreeOutputStream::Stdout, false, b"a")?;
        spool.seal()?;
        for mut position in spool.positions() {
            position.contiguous_through = 1;
            spool.acknowledge(&position)?;
        }
        drop(spool);
        let path = dir.0.join("position.json");
        let mut old: serde_json::Value = serde_json::from_reader(File::open(&path)?)?;
        for field in [
            "remote_origin",
            "host_confirmed_through",
            "local_archive_through",
        ] {
            old.as_object_mut().unwrap().remove(field);
        }
        serde_json::to_writer(File::create(path)?, &old)?;
        let legacy = Spool::open(&dir.0, tree, &config)?;
        assert_eq!(
            legacy.positions()[slot(&Consumer::Archive)].contiguous_through,
            0
        );
        assert!(segment_path(&dir.0, 1).exists());
        Ok(())
    }

    #[test]
    fn idle_seal_consumes_only_the_pending_resume_after_a_successful_checkpoint() -> io::Result<()>
    {
        let dir = std::env::temp_dir().join(format!("raw-resumed-tail-{}", std::process::id()));
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(dir.clone());
        let tree = TreeRef {
            launch_id: "launch".into(),
            tree_generation: 1,
            tree_id: "tree".into(),
        };
        let output = RawOutput::new(Spool::open(&dir, tree, &InstanceConfig::default())?);
        let capture = || {
            output.capture(
                &mut &b"x\n"[..],
                &TreeOutputStream::Stdout,
                &mut [0; 2],
                &mut false,
            )
        };
        output.disk.budget.lock().unwrap().pipe.resumes = 1;
        capture()?;
        fs::create_dir(dir.join("position.tmp"))?;
        assert!(output.retry_idle_seal());
        fs::remove_dir(dir.join("position.tmp"))?;
        assert!(!output.retry_idle_seal());
        assert_eq!(output.archive_snapshot(false)?.segments.len(), 1);
        capture()?;
        assert!(!output.retry_idle_seal());
        let snapshot = output.archive_snapshot(false)?;
        assert_eq!(snapshot.segments.len(), 1);
        assert_eq!(snapshot.pipe_wait.resumes, 1);
        Ok(())
    }

    #[test]
    fn snapshot_distinguishes_the_lone_full_tail_and_replays_past_loss() -> io::Result<()> {
        let dir = std::env::temp_dir().join(format!("raw-snapshot-{}", std::process::id()));
        let tree = TreeRef {
            launch_id: "launch".into(),
            tree_generation: 1,
            tree_id: "tree".into(),
        };
        let config = InstanceConfig {
            tree_unconfirmed_bytes: Some(2 * (HEADER + 2) as u64),
        };
        let mut spool = Spool::open(&dir, tree.clone(), &config)?;
        spool.append(&TreeOutputStream::Stdout, false, b"a\n")?;
        spool.seal()?;
        let output = RawOutput::new(spool);
        let capture = || {
            output.capture(
                &mut &b"b\n"[..],
                &TreeOutputStream::Stdout,
                &mut [0; 2],
                &mut false,
            )
        };
        // A partial reservation below capacity leaves the second segment open.
        for mut p in output.positions() {
            p.contiguous_through = 1;
            output.ack(&p)?;
        }
        capture()?;
        assert!(output.archive_snapshot(false)?.segments.is_empty());
        capture()?;
        let full = output.archive_snapshot(false)?;
        assert_eq!(full.segments.len(), 1);
        assert_eq!((full.segments[0].first, full.segments[0].last), (2, 3));
        assert!(full.gaps.is_empty());
        drop(output);

        let file = segment_path(&dir, 2);
        OpenOptions::new()
            .append(true)
            .open(&file)?
            .write_all(&[0; 7])?;
        let mut spool = Spool::open(&dir, tree, &InstanceConfig::default())?;
        spool.append(&TreeOutputStream::Stdout, false, b"after")?;
        let recovered = RawOutput::new(spool).archive_snapshot(true)?;
        assert_eq!(recovered.segments.len(), 2);
        assert_eq!(
            recovered.segments[0].valid_bytes,
            Some((2 * (HEADER + 2)) as u64)
        );
        assert_eq!((recovered.gaps[0].first, recovered.gaps[0].last), (4, 4));
        assert_eq!(
            (recovered.segments[1].first, recovered.segments[1].last),
            (5, 5)
        );
        fs::remove_dir_all(dir)
    }

    #[test]
    fn default_quota_counts_encoded_segments_before_reading_the_pipe() {
        let config = InstanceConfig::default();
        let mut disk = DiskBudget {
            used: 0,
            limit: config.limit().unwrap(),
            pipe: PipeWait::default(),
        };
        for _ in 0..1023 {
            assert_eq!(disk.read_capacity(), FRAGMENT_BYTES);
            disk.charge(SEGMENT_BYTES);
        }
        disk.charge(SEGMENT_BYTES - HEADER as u64 - 1);
        assert_eq!(disk.read_capacity(), 1);
        disk.charge(HEADER as u64 + 1);
        assert_eq!(disk.used, 1_073_741_824);
        assert_eq!(disk.read_capacity(), 0);
        println!(
            "1024 × 1 MiB: unconfirmed_bytes={}, pipe_read_capacity=0",
            disk.used
        );
        disk.reclaim(SEGMENT_BYTES);
        assert_eq!(disk.read_capacity(), FRAGMENT_BYTES);
    }
}
