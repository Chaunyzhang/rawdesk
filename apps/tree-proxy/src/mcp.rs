//! One loopback HTTP endpoint survives engine replacement with its tree. The
//! engine receives the entire HTTP message, including the original token path.
use super::{
    decode_record, segment_path, write_record, RawOutput, Reservation, Segment, Spool, TreeQuota,
    FRAGMENT_BYTES, HEADER,
};
use crate::platform::LocalStream;
use crate::{base, control::Binding, invalid, same_tree, slot, tree::*};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use rawdesk_contracts::AuthenticatedRoundLink;
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Seek, Write},
    net::{Ipv4Addr, Shutdown, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Condvar, Mutex},
    thread::{self, JoinHandle},
};

// At tree startup, include retained MCP segments before the raw reader can
// consume any credit. Incomplete uploads were never published or forwarded.
pub(super) fn recover_usage(root: &Path) -> io::Result<u64> {
    let entries = match fs::read_dir(root.join("mcp")) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(err),
    };
    let mut used = 0;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.ends_with(".seg") {
            used += entry.metadata()?.len();
        } else if name == "request.tmp" || (name.starts_with("request-") && name.ends_with(".tmp"))
        {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(used)
}

pub(super) fn read_request(file: &mut File, sequence: i64, out: &mut impl Write) -> io::Result<()> {
    loop {
        let fragment = decode_record(file)?;
        // Continuations inherit the segment's sequence. Older segments repeat
        // the sequence in every record. The final record always binds the ID.
        if fragment.sequence != sequence && !(fragment.continued && fragment.sequence == 0) {
            return Err(invalid("MCP request sequence mismatch"));
        }
        out.write_all(&fragment.bytes)?;
        if !fragment.continued {
            if file.stream_position()? != file.metadata()?.len() {
                return Err(invalid("trailing MCP request records"));
            }
            return Ok(());
        }
    }
}

impl Spool {
    fn open_mcp(raw: &RawOutput) -> io::Result<Self> {
        let (dir, tree, origin) = {
            let live = raw.live.lock().unwrap();
            (
                live.spool.dir.join("mcp"),
                live.spool.tree().clone(),
                live.spool.state.remote_origin.clone(),
            )
        };
        Self::open_stream(
            &dir,
            tree,
            raw.disk.clone(),
            StreamPositionStream::McpRequest,
            origin,
        )
    }

    fn append_request(&mut self, mut upload: Upload) -> io::Result<i64> {
        let seq = self.state.next;
        write_record(upload.file.as_mut().unwrap(), seq, 0, &upload.fragment)?;
        upload.file.take().unwrap().sync_all()?;
        let path = segment_path(&self.dir, seq);
        fs::rename(upload.path.as_ref().unwrap(), &path)?;
        upload.path = Some(path);
        super::sync_dir(&self.dir)?;
        // Only published requests own numbers. Reopen scans these filenames,
        // and collection checkpoints the next number before unlinking them.
        self.state.next += 1;
        let bytes = upload.reserved.bytes;
        self.segments.push_back(Segment {
            first: seq,
            last: seq,
            bytes,
        });
        upload.reserved.commit(bytes);
        upload.path = None;
        Ok(seq)
    }
}

struct Upload {
    path: Option<PathBuf>,
    file: Option<File>,
    fragment: Vec<u8>,
    payload: u64,
    reserved: Reservation,
}

impl Upload {
    fn new(path: PathBuf, disk: &Arc<TreeQuota>) -> io::Result<Self> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        Ok(Self {
            path: Some(path),
            file: Some(file),
            fragment: Vec::with_capacity(FRAGMENT_BYTES),
            payload: 0,
            reserved: Reservation::new(disk),
        })
    }

    fn additional_space(&self, additional: u64) -> u64 {
        let total = self.payload.saturating_add(additional);
        let encoded = total.saturating_add(total.div_ceil(FRAGMENT_BYTES as u64) * HEADER as u64);
        encoded - self.reserved.bytes
    }

    fn push(&mut self, mut bytes: &[u8]) -> io::Result<()> {
        self.reserved
            .grow(self.additional_space(bytes.len() as u64))?;
        self.payload += bytes.len() as u64;
        while !bytes.is_empty() {
            if self.fragment.len() == FRAGMENT_BYTES {
                write_record(self.file.as_mut().unwrap(), 0, 2, &self.fragment)?;
                self.fragment.clear();
            }
            let count = bytes.len().min(FRAGMENT_BYTES - self.fragment.len());
            self.fragment.extend_from_slice(&bytes[..count]);
            bytes = &bytes[count..];
        }
        Ok(())
    }
}

impl Drop for Upload {
    fn drop(&mut self) {
        drop(self.file.take());
        if let Some(path) = &self.path {
            let _ = fs::remove_file(path);
        }
    }
}

enum RequestBody {
    Local(Upload),
    Remote(Vec<u8>, Reservation),
}

impl RequestBody {
    fn check_space(&self, additional: u64) -> io::Result<()> {
        let (reservation, bytes) = match self {
            Self::Local(upload) => (&upload.reserved, upload.additional_space(additional)),
            Self::Remote(_, reservation) => (reservation, additional),
        };
        reservation.disk.budget.lock().unwrap().check_space(bytes)
    }

    fn push(&mut self, bytes: &[u8]) -> io::Result<()> {
        match self {
            Self::Local(upload) => upload.push(bytes),
            Self::Remote(body, reserved) => {
                reserved.grow(bytes.len() as u64)?;
                body.extend_from_slice(bytes);
                Ok(())
            }
        }
    }
}

type Answer = mpsc::Sender<Vec<u8>>;

enum RemoteMessage {
    Request(McpRequest),
    Drained,
}

struct RemotePeer {
    binding: Binding,
    socket: LocalStream,
    requests: Option<mpsc::Sender<RemoteMessage>>,
    pending: BTreeMap<i64, Answer>,
}

#[derive(Default)]
struct RemoteState {
    sequence: i64,
    peer: Option<RemotePeer>,
}

struct Remote {
    tree: TreeRef,
    disk: Arc<TreeQuota>,
    state: Mutex<RemoteState>,
}

fn unavailable(id: &str, unknown: bool, close: bool) -> Vec<u8> {
    let (code, retry) = if unknown {
        ("EFFECT_UNKNOWN", "reconcileFirst")
    } else {
        ("HOST_OFFLINE", "none")
    };
    let body = serde_json::json!({"error": {"code": code, "retry": retry, "location": "execution.rpc", "correlationId": id}}).to_string();
    let connection = if close { "Connection: close\r\n" } else { "" };
    format!("HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n{connection}Content-Length: {}\r\n\r\n{}", body.len(), body).into_bytes()
}

impl Remote {
    fn disconnect(&self, peer: RemotePeer) {
        let _ = peer.socket.shutdown(Shutdown::Both);
        for (seq, answer) in peer.pending {
            let _ = answer.send(unavailable(&command_id(&self.tree, seq), true, false));
        }
    }
}

struct State {
    spool: Spool,
    upload_id: u64,
    peers: [Option<Arc<Binding>>; 3],
    pending: BTreeMap<i64, mpsc::Sender<Vec<u8>>>,
}

pub struct Endpoint {
    listener: TcpListener,
    host: String,
    path: String,
    local: base::InstanceAddress,
    local_state: Option<Mutex<State>>,
    remote: Option<Remote>,
    changed: Condvar,
}

impl Endpoint {
    /// Use the live tree's RawOutput to share its disk quota. Register the digest of the URL
    /// path token with the engine before passing the URL to the vendor session.
    pub fn bind(
        raw: &RawOutput,
        local: base::InstanceAddress,
        remote: bool,
    ) -> io::Result<Arc<Self>> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let host = listener.local_addr()?.to_string();
        let mut secret = [0; 32];
        #[cfg(windows)]
        crate::platform::random(&mut secret)?;
        #[cfg(unix)]
        File::open("/dev/urandom")?.read_exact(&mut secret)?;
        Ok(Arc::new(Self {
            listener,
            host,
            path: format!("/{}", URL_SAFE_NO_PAD.encode(secret)),
            local,
            local_state: if remote {
                None
            } else {
                Some(Mutex::new(State {
                    spool: Spool::open_mcp(raw)?,
                    upload_id: 0,
                    peers: Default::default(),
                    pending: BTreeMap::new(),
                }))
            },
            remote: remote.then(|| Remote {
                tree: raw.live.lock().unwrap().spool.tree().clone(),
                disk: raw.disk.clone(),
                state: Mutex::new(RemoteState::default()),
            }),
            changed: Condvar::new(),
        }))
    }

    pub fn confirm_remote(&self, ack: &RemoteArchiveAck) -> io::Result<()> {
        let state = self
            .local_state
            .as_ref()
            .ok_or_else(|| invalid("Remote MCP cannot replay"))?;
        state.lock().unwrap().spool.confirm_remote(ack)?;
        self.changed.notify_all();
        Ok(())
    }

    pub fn url(&self) -> String {
        format!("http://{}{}", self.host, self.path)
    }

    /// Called by the listener loop. Neither an incomplete HTTP input nor an
    /// unanswered tool call holds the spool lock or stops the next accept.
    pub fn accept(self: &Arc<Self>) -> io::Result<JoinHandle<io::Result<()>>> {
        let (socket, _) = self.listener.accept()?;
        let endpoint = Arc::clone(self);
        Ok(thread::spawn(move || endpoint.serve_http(socket)))
    }

    fn serve_http(&self, socket: TcpStream) -> io::Result<()> {
        let mut input = BufReader::new(socket);
        while !input.fill_buf()?.is_empty() {
            let (upload, close) = match read_http(&mut input, self) {
                Ok(message) => message,
                Err(err) if err.kind() == io::ErrorKind::NotConnected && self.remote.is_some() => {
                    let remote = self.remote.as_ref().unwrap();
                    let id = {
                        let mut state = remote.state.lock().unwrap();
                        state.sequence += 1;
                        command_id(&remote.tree, state.sequence)
                    };
                    input.get_mut().write_all(&unavailable(&id, false, true))?;
                    return Ok(());
                }
                Err(err) => {
                    let status = match err.kind() {
                        io::ErrorKind::WouldBlock => "503 Service Unavailable",
                        io::ErrorKind::PermissionDenied => "403 Forbidden",
                        _ => "400 Bad Request",
                    };
                    write!(
                        input.get_mut(),
                        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                    )?;
                    return Err(err);
                }
            };
            let (tx, rx) = mpsc::channel();
            let _reservation = match upload {
                RequestBody::Local(upload) => {
                    let mut state = self.local_state.as_ref().unwrap().lock().unwrap();
                    let sequence = state.spool.append_request(upload)?;
                    state.pending.insert(sequence, tx);
                    self.changed.notify_all();
                    None
                }
                RequestBody::Remote(body, reserved) => {
                    self.send_remote(body, tx);
                    Some(reserved)
                }
            };
            let response = rx
                .recv()
                .map_err(|_| invalid("MCP response channel closed"))?;
            input.get_mut().write_all(&response)?;
            if close {
                break;
            }
        }
        Ok(())
    }

    fn send_remote(&self, body: Vec<u8>, answer: Answer) {
        let remote = self.remote.as_ref().unwrap();
        let mut state = remote.state.lock().unwrap();
        state.sequence += 1;
        let sequence = state.sequence;
        let id = command_id(&remote.tree, sequence);
        if let Some(peer) = state.peer.as_mut().filter(|peer| peer.requests.is_some()) {
            let frame = McpRequest {
                header: FrameHeader {
                    sender: address(&self.local),
                    receiver: address(&peer.binding.peer),
                    engine_launch_id: peer.binding.engine_launch_id.clone(),
                    protocol_major: 1,
                    connection_generation: peer.binding.connection_generation,
                    request_id: id.clone(),
                },
                tree: remote.tree.clone(),
                sequence,
                command_id: id.clone(),
                bytes_base64: STANDARD.encode(body),
                kind: McpRequestKind::TreeMcpRequest,
            };
            if peer
                .requests
                .as_ref()
                .unwrap()
                .send(RemoteMessage::Request(frame))
                .is_ok()
            {
                peer.pending.insert(sequence, answer);
                return;
            }
        }
        let _ = answer.send(unavailable(&id, false, false));
    }

    // Only the authenticated guardian can attach. No queue survives the link
    // and the reader matches each answer to the original in-flight call.
    pub fn serve_remote(&self, binding: Binding, socket: LocalStream) -> io::Result<()> {
        let remote = self
            .remote
            .as_ref()
            .ok_or_else(|| invalid("Not a remote MCP endpoint"))?;
        let generation = binding.connection_generation;
        let greeting = serde_json::json!({
            "generation": generation, "engineLaunchId": binding.engine_launch_id, "drain": true,
        });
        let mut writer = socket.try_clone()?;
        let (requests, rx) = mpsc::channel::<RemoteMessage>();
        let peer = RemotePeer {
            binding,
            socket: socket.try_clone()?,
            requests: Some(requests),
            pending: BTreeMap::new(),
        };
        {
            let mut state = remote.state.lock().unwrap();
            if state
                .peer
                .as_ref()
                .is_some_and(|old| old.binding.connection_generation >= generation)
            {
                return Err(invalid("WRITE_CONFLICT"));
            }
            if let Some(old) = state.peer.replace(peer) {
                remote.disconnect(old);
            }
        }
        let output = thread::spawn(move || {
            if writeln!(writer, "{greeting}").is_err() {
                let _ = writer.shutdown(Shutdown::Both);
                return;
            }
            for message in rx {
                let written = match message {
                    RemoteMessage::Request(request) => serde_json::to_writer(&mut writer, &request)
                        .map_err(io::Error::other)
                        .and_then(|()| writeln!(writer)),
                    RemoteMessage::Drained => writeln!(writer, "{}", r#"{"kind":"mcp.drained"}"#),
                };
                if written.is_err() {
                    let _ = writer.shutdown(Shutdown::Both);
                    break;
                }
            }
        });
        let received = (|| -> io::Result<()> {
            for line in BufReader::new(socket).lines() {
                let line = line?;
                let mut state = remote.state.lock().unwrap();
                let peer = state
                    .peer
                    .as_mut()
                    .filter(|peer| peer.binding.connection_generation == generation)
                    .ok_or_else(|| invalid("WRITE_CONFLICT"))?;
                if line == r#"{"kind":"mcp.drain"}"# {
                    // Under the admission lock, close intake and place the
                    // marker behind every request already queued to this peer.
                    if let Some(requests) = peer.requests.take() {
                        requests
                            .send(RemoteMessage::Drained)
                            .map_err(io::Error::other)?;
                    }
                    continue;
                }
                let reply: McpReply = serde_json::from_str(&line)?;
                reply
                    .header
                    .check_inbound(&AuthenticatedRoundLink {
                        local: &self.local,
                        peer: &peer.binding.peer,
                        engine_launch_id: &peer.binding.engine_launch_id,
                        connection_generation: generation,
                    })
                    .map_err(|_| invalid("MCP reply does not match the original link"))?;
                if !same_tree(&reply.tree, &remote.tree)
                    || reply.command_id != command_id(&reply.tree, reply.sequence)
                    || reply.header.request_id != reply.command_id
                {
                    return Err(invalid("MCP reply does not match the original call"));
                }
                let bytes = STANDARD
                    .decode(&reply.bytes_base64)
                    .map_err(|_| invalid("invalid MCP reply bytes"))?;
                if let Some(answer) = peer.pending.remove(&reply.sequence) {
                    let _ = answer.send(bytes);
                }
            }
            Ok(())
        })();
        {
            let mut state = remote.state.lock().unwrap();
            if state
                .peer
                .as_ref()
                .is_some_and(|peer| peer.binding.connection_generation == generation)
            {
                remote.disconnect(state.peer.take().unwrap());
            }
        }
        let _ = output.join();
        received
    }

    fn begin_upload(&self) -> io::Result<RequestBody> {
        if let Some(remote) = &self.remote {
            return Ok(RequestBody::Remote(
                Vec::new(),
                Reservation::new(&remote.disk),
            ));
        }
        let mut state = self.local_state.as_ref().unwrap().lock().unwrap();
        state.upload_id += 1;
        Upload::new(
            state
                .spool
                .dir
                .join(format!("request-{}.tmp", state.upload_id)),
            &state.spool.disk,
        )
        .map(RequestBody::Local)
    }

    pub fn positions(&self) -> [StreamPosition; 2] {
        if let Some(state) = &self.local_state {
            let [engine, _, archive] = state.lock().unwrap().spool.positions();
            return [engine, archive];
        }
        [Consumer::Engine, Consumer::Archive].map(|consumer| StreamPosition {
            consumer,
            stream: StreamPositionStream::McpRequest,
            contiguous_through: 0,
            gaps: vec![],
        })
    }

    /// The wiring layer supplies the binding from the authenticated socket.
    pub fn attach(self: &Arc<Self>, binding: Binding) -> io::Result<Replay> {
        let mut state = self
            .local_state
            .as_ref()
            .ok_or_else(|| invalid("Remote MCP cannot replay"))?
            .lock()
            .unwrap();
        if matches!(binding.consumer, Consumer::DriverHost) {
            return Err(invalid("ACCESS_DENIED"));
        }
        let role = slot(&binding.consumer);
        if state.peers[role].as_ref().is_some_and(|old| {
            old.engine_launch_id == binding.engine_launch_id
                && old.connection_generation >= binding.connection_generation
        }) {
            return Err(invalid("WRITE_CONFLICT"));
        }
        let binding = Arc::new(binding);
        state.peers[role] = Some(binding.clone());
        let next = state.spool.state.positions[role].contiguous_through + 1;
        self.changed.notify_all();
        Ok(Replay {
            endpoint: self.clone(),
            binding,
            next,
        })
    }
}

pub struct Replay {
    endpoint: Arc<Endpoint>,
    binding: Arc<Binding>,
    next: i64,
}

fn address(a: &base::InstanceAddress) -> InstanceAddress {
    InstanceAddress {
        device_id: a.device_id.clone(),
        instance_id: a.instance_id.clone(),
    }
}

fn command_id(tree: &TreeRef, sequence: i64) -> String {
    format!("{}:{sequence}", tree.launch_id)
}

impl Replay {
    fn current(&self, state: &State) -> io::Result<()> {
        if state.peers[slot(&self.binding.consumer)]
            .as_ref()
            .is_some_and(|b| Arc::ptr_eq(b, &self.binding))
        {
            Ok(())
        } else {
            Err(invalid("WRITE_CONFLICT"))
        }
    }

    fn check(&self, state: &State, header: &FrameHeader, tree: &TreeRef) -> io::Result<()> {
        self.current(state)?;
        header
            .check_inbound(&AuthenticatedRoundLink {
                local: &self.endpoint.local,
                peer: &self.binding.peer,
                engine_launch_id: &self.binding.engine_launch_id,
                connection_generation: self.binding.connection_generation,
            })
            .map_err(|code| invalid(serde_json::to_value(code).unwrap().as_str().unwrap()))?;
        if !same_tree(state.spool.tree(), tree) {
            return Err(invalid("WRITE_CONFLICT"));
        }
        Ok(())
    }

    /// Blocks until a complete request is durable or this link is replaced.
    pub fn next_request(&mut self) -> io::Result<McpRequest> {
        let mut state = self.endpoint.local_state.as_ref().unwrap().lock().unwrap();
        let mut file = loop {
            self.current(&state)?;
            if let Some(segment) = state.spool.locate(self.next)? {
                break File::open(segment.path)?;
            }
            state = self.endpoint.changed.wait(state).unwrap();
        };
        let tree = state.spool.tree().clone();
        drop(state);
        let sequence = self.next;
        let mut encoder = base64::write::EncoderStringWriter::new(&STANDARD);
        read_request(&mut file, sequence, &mut encoder)?;
        let bytes_base64 = encoder.into_inner();
        let command_id = command_id(&tree, sequence);
        self.next += 1;
        Ok(McpRequest {
            header: FrameHeader {
                sender: address(&self.endpoint.local),
                receiver: address(&self.binding.peer),
                engine_launch_id: self.binding.engine_launch_id.clone(),
                connection_generation: self.binding.connection_generation,
                protocol_major: 1,
                request_id: command_id.clone(),
            },
            tree,
            sequence,
            command_id,
            kind: McpRequestKind::TreeMcpRequest,
            bytes_base64,
        })
    }

    pub fn reply(&self, reply: &McpReply) -> io::Result<()> {
        let mut state = self.endpoint.local_state.as_ref().unwrap().lock().unwrap();
        self.check(&state, &reply.header, &reply.tree)?;
        if !matches!(self.binding.consumer, Consumer::Engine)
            || !(1..self.next).contains(&reply.sequence)
            || reply.command_id != command_id(&reply.tree, reply.sequence)
            || reply.header.request_id != reply.command_id
        {
            return Err(invalid("MCP reply does not match the original call"));
        }
        let bytes = STANDARD
            .decode(&reply.bytes_base64)
            .map_err(|_| invalid("invalid MCP reply bytes"))?;
        if let Some(client) = state.pending.remove(&reply.sequence) {
            let _ = client.send(bytes);
        }
        Ok(())
    }

    /// A durable ack is separate from an HTTP response. Keep a live call
    /// replayable until the engine has returned its matching response.
    pub fn acknowledge(&self, ack: &StreamAck) -> io::Result<()> {
        let mut state = self.endpoint.local_state.as_ref().unwrap().lock().unwrap();
        self.check(&state, &ack.header, &ack.tree)?;
        let through = ack.position.contiguous_through;
        if slot(&ack.position.consumer) != slot(&self.binding.consumer)
            || through >= self.next
            || (matches!(self.binding.consumer, Consumer::Engine)
                && state.pending.range(..=through).next().is_some())
        {
            return Err(invalid("MCP acknowledgement outside delivered prefix"));
        }
        state.spool.acknowledge(&ack.position)
    }
}

fn line(input: &mut impl BufRead, remaining: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    input.take(remaining as u64).read_until(b'\n', &mut bytes)?;
    if !bytes.ends_with(b"\r\n") {
        return Err(invalid("incomplete HTTP line"));
    }
    Ok(bytes)
}

fn append_body(
    input: &mut impl BufRead,
    upload: &mut RequestBody,
    mut size: u64,
) -> io::Result<()> {
    // Reject a length that already cannot fit, but charge only bytes actually
    // received. A slow upload leaves the rest of the tree's space available.
    upload.check_space(size)?;
    while size > 0 {
        let buf = input.fill_buf()?;
        if buf.is_empty() {
            return Err(invalid("incomplete HTTP body"));
        }
        let count = size.min(buf.len() as u64) as usize;
        upload.push(&buf[..count])?;
        input.consume(count);
        size -= count as u64;
    }
    Ok(())
}

fn chunked(input: &mut impl BufRead, upload: &mut RequestBody) -> io::Result<()> {
    loop {
        let size_line = line(input, FRAGMENT_BYTES)?;
        let size_text = size_line[..size_line.len() - 2]
            .split(|b| *b == b';')
            .next()
            .unwrap();
        if size_text.is_empty() || !size_text.iter().all(u8::is_ascii_hexdigit) {
            return Err(invalid("invalid chunk length"));
        }
        let size = u64::from_str_radix(std::str::from_utf8(size_text).unwrap(), 16)
            .map_err(|_| invalid("invalid chunk length"))?;
        upload.push(&size_line)?;
        if size == 0 {
            loop {
                let trailer = line(input, FRAGMENT_BYTES)?;
                let end = trailer == b"\r\n";
                upload.push(&trailer)?;
                if end {
                    return Ok(());
                }
            }
        }
        append_body(input, upload, size)?;
        if line(input, 2)? != b"\r\n" {
            return Err(invalid("invalid HTTP chunk end"));
        }
        upload.push(b"\r\n")?;
    }
}

fn read_http(
    input: &mut BufReader<TcpStream>,
    endpoint: &Endpoint,
) -> io::Result<(RequestBody, bool)> {
    let host = &endpoint.host;
    let path = endpoint.path.as_str();
    let mut raw = line(input, FRAGMENT_BYTES)?;
    let start = std::str::from_utf8(&raw[..raw.len() - 2])
        .map_err(|_| invalid("invalid HTTP request line"))?;
    let mut parts = start.split(' ');
    let method = parts.next().unwrap_or_default();
    if method.is_empty() || parts.next() != Some(path) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut close = match parts.next() {
        Some("HTTP/1.1") => false,
        Some("HTTP/1.0") => true,
        _ => return Err(invalid("invalid HTTP version")),
    };
    if parts.next().is_some() {
        return Err(invalid("invalid HTTP request line"));
    }

    let mut seen_host = false;
    let mut seen_origin = false;
    let mut length = None;
    let mut transfer = false;
    loop {
        let header = line(input, FRAGMENT_BYTES - raw.len())?;
        raw.extend_from_slice(&header);
        if header == b"\r\n" {
            break;
        }
        let end = header.len() - 2;
        let colon = header[..end]
            .iter()
            .position(|b| *b == b':')
            .ok_or_else(|| invalid("invalid HTTP header"))?;
        let name = &header[..colon];
        if name.is_empty()
            || !name
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(b))
        {
            return Err(invalid("invalid HTTP field name"));
        }
        let value = header[colon + 1..end].trim_ascii();
        if name.eq_ignore_ascii_case(b"host") {
            if seen_host || value != host.as_bytes() {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            seen_host = true;
        } else if name.eq_ignore_ascii_case(b"origin") {
            if seen_origin || value != format!("http://{host}").as_bytes() {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            seen_origin = true;
        } else if name.eq_ignore_ascii_case(b"content-length") {
            if length.is_some() || value.is_empty() || !value.iter().all(u8::is_ascii_digit) {
                return Err(invalid("invalid HTTP content length"));
            }
            length = Some(
                std::str::from_utf8(value)
                    .unwrap()
                    .parse()
                    .map_err(|_| invalid("invalid HTTP content length"))?,
            );
        } else if name.eq_ignore_ascii_case(b"transfer-encoding") {
            if transfer || !value.eq_ignore_ascii_case(b"chunked") {
                return Err(invalid("unsupported HTTP transfer encoding"));
            }
            transfer = true;
        } else if name.eq_ignore_ascii_case(b"connection") {
            close |= value
                .split(|b| *b == b',')
                .any(|v| v.trim_ascii().eq_ignore_ascii_case(b"close"));
        }
    }
    if !seen_host {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    if transfer && length.is_some() {
        return Err(invalid("ambiguous HTTP body framing"));
    }
    if endpoint.remote.as_ref().is_some_and(|remote| {
        remote
            .state
            .lock()
            .unwrap()
            .peer
            .as_ref()
            .and_then(|peer| peer.requests.as_ref())
            .is_none()
    }) {
        return Err(io::ErrorKind::NotConnected.into());
    }
    let mut upload = endpoint.begin_upload()?;
    upload.push(&raw)?;
    drop(raw);
    if transfer {
        chunked(input, &mut upload)?;
    } else {
        append_body(input, &mut upload, length.unwrap_or(0))?;
    }
    Ok((upload, close))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn binding(consumer: Consumer, generation: i64) -> Binding {
        Binding {
            peer: base::InstanceAddress {
                device_id: "mac".into(),
                instance_id: "engine".into(),
            },
            engine_launch_id: format!("engine-{generation}"),
            connection_generation: generation,
            consumer,
        }
    }

    fn inbound(request: &McpRequest) -> FrameHeader {
        let mut header = request.header.clone();
        std::mem::swap(&mut header.sender, &mut header.receiver);
        header
    }

    fn ack(replay: &Replay, request: &McpRequest) -> StreamAck {
        StreamAck {
            kind: StreamAckKind::TreeAck,
            tree: request.tree.clone(),
            header: inbound(request),
            position: StreamPosition {
                consumer: replay.binding.consumer.clone(),
                contiguous_through: request.sequence,
                gaps: vec![],
                stream: StreamPositionStream::McpRequest,
            },
        }
    }

    #[cfg(unix)]
    #[test]
    fn remote_mcp_disconnect_discards_live_requests_without_spooling() -> io::Result<()> {
        use crate::platform::LocalListener;
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let root = Scratch(std::env::temp_dir().join(format!(
                "rd-mcp-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .subsec_nanos()
            )));
        let tree = TreeRef {
            tree_id: "tree".into(),
            launch_id: "remote-launch".into(),
            tree_generation: 1,
        };
        let raw = RawOutput::new(Spool::open(
            &root.0,
            tree,
            &crate::spool::InstanceConfig::default(),
        )?);
        let endpoint = Endpoint::bind(
            &raw,
            base::InstanceAddress {
                instance_id: "proxy".into(),
                device_id: "mac".into(),
            },
            true,
        )?;
        let request = || -> io::Result<(TcpStream, JoinHandle<io::Result<()>>)> {
            let mut socket = TcpStream::connect(&endpoint.host)?;
            socket.set_read_timeout(Some(std::time::Duration::from_secs(2)))?;
            let worker = endpoint.accept()?;
            write!(socket, "POST {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{{}}",
                endpoint.path, endpoint.host)?;
            Ok((socket, worker))
        };
        let finish =
            |(mut socket, worker): (TcpStream, JoinHandle<io::Result<()>>)| -> io::Result<String> {
                let mut result = String::new();
                socket.read_to_string(&mut result)?;
                worker.join().unwrap()?;
                Ok(result)
            };
        let mut offline = TcpStream::connect(&endpoint.host)?;
        offline.set_read_timeout(Some(std::time::Duration::from_secs(2)))?;
        let offline_worker = endpoint.accept()?;
        write!(
            offline,
            "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Length: 9999999999\r\n\r\n",
            endpoint.path, endpoint.host
        )?;
        let early = finish((offline, offline_worker))?;
        assert!(early.contains("\"code\":\"HOST_OFFLINE\""));
        let path = root.0.join("rpc.sock");
        let listener = LocalListener::bind(&path)?;
        let guardian = LocalStream::connect(&path)?;
        let mut guardian_out = guardian.try_clone()?;
        let peer = listener.incoming().next().unwrap()?;
        let service = endpoint.clone();
        let serving =
            thread::spawn(move || service.serve_remote(binding(Consumer::Engine, 1), peer));
        let mut lines = BufReader::new(guardian).lines();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&lines.next().unwrap()?)?["generation"],
            1
        );
        let first = request()?;
        let second = request()?;
        let first_wire: McpRequest = serde_json::from_str(&lines.next().unwrap()?)?;
        let second_wire: McpRequest = serde_json::from_str(&lines.next().unwrap()?)?;
        assert_ne!(first_wire.command_id, second_wire.command_id);
        assert_eq!(
            endpoint
                .remote
                .as_ref()
                .unwrap()
                .state
                .lock()
                .unwrap()
                .peer
                .as_ref()
                .unwrap()
                .pending
                .len(),
            2
        );
        writeln!(
            guardian_out,
            "{}",
            serde_json::json!({ "kind": "mcp.drain" })
        )?;
        let drained = lines
            .next()
            .ok_or_else(|| invalid("Guardian drain closed before the queued-request boundary"))??;
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&drained)?["kind"],
            "mcp.drained"
        );
        assert!(finish(request()?)?.contains("\"code\":\"HOST_OFFLINE\""));
        assert!(early.contains("Connection: close\r\n"));
        drop(guardian_out);
        drop(lines);
        serving.join().unwrap()?;
        assert!(finish(first)?.contains("\"code\":\"EFFECT_UNKNOWN\""));
        assert!(finish(second)?.contains("\"code\":\"EFFECT_UNKNOWN\""));
        assert!(finish(request()?)?.contains("\"code\":\"HOST_OFFLINE\""));
        assert!(!root.0.join("mcp").exists());
        assert!(endpoint
            .remote
            .as_ref()
            .unwrap()
            .state
            .lock()
            .unwrap()
            .peer
            .is_none());
        assert!(endpoint
            .positions()
            .iter()
            .all(|position| position.contiguous_through == 0));
        Ok(())
    }

    #[test]
    fn shared_tree_quota_returns_503_and_collection_releases_pipe_credit() -> io::Result<()> {
        let root = std::env::temp_dir().join(format!("task33-quota-{}", std::process::id()));
        let tree = TreeRef {
            tree_id: "tree".into(),
            launch_id: "proxy".into(),
            tree_generation: 1,
        };
        let limit = 4096;
        let config = crate::spool::InstanceConfig {
            tree_unconfirmed_bytes: Some(limit),
        };
        let mut spool = Spool::open(&root, tree, &config)?;
        spool.append(&TreeOutputStream::Stdout, false, b"original")?;
        let raw = Arc::new(RawOutput::new(spool));
        let endpoint = Endpoint::bind(
            &raw,
            base::InstanceAddress {
                instance_id: "proxy".into(),
                device_id: "mac".into(),
            },
            false,
        )?;
        let header = |length| {
            format!("POST {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nContent-Length: {:04}\r\n\r\n", endpoint.path, endpoint.host, length)
        };
        let body_len = limit as usize - HEADER - header(0).len();
        let head = header(body_len);
        let mut client = TcpStream::connect(&endpoint.host)?;
        let worker = endpoint.accept()?;
        client.write_all(head.as_bytes())?;
        let mut response = String::new();
        client.read_to_string(&mut response)?;
        assert!(response.starts_with("HTTP/1.1 503 "));
        assert_eq!(
            worker.join().unwrap().unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        assert_eq!(raw.unconfirmed_bytes(), (HEADER + 8) as u64);
        for mut p in raw.positions() {
            p.contiguous_through = 1;
            raw.ack(&p)?;
        }

        let mut client = TcpStream::connect(&endpoint.host)?;
        let worker = endpoint.accept()?;
        client.write_all(head.as_bytes())?;
        client.write_all(&vec![b'x'; body_len])?;
        let mut engine = endpoint.attach(binding(Consumer::Engine, 1))?;
        let request = engine.next_request()?;
        assert_eq!(request.sequence, 1);
        assert_eq!(raw.unconfirmed_bytes(), limit);
        let captured = raw.clone();
        let pipe = thread::spawn(move || {
            captured.capture(
                &mut b"r".as_slice(),
                &TreeOutputStream::Stdout,
                &mut [0; 1],
                &mut false,
            )
        });
        let ok = "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n";
        engine.reply(&McpReply {
            tree: request.tree.clone(),
            kind: McpReplyKind::TreeMcpReply,
            header: inbound(&request),
            sequence: 1,
            command_id: request.command_id.clone(),
            bytes_base64: STANDARD.encode(ok),
        })?;
        response.clear();
        client.read_to_string(&mut response)?;
        assert_eq!(response, ok);
        worker.join().unwrap()?;
        engine.acknowledge(&ack(&engine, &request))?;
        assert_eq!(raw.unconfirmed_bytes(), limit);
        let mut archive = endpoint.attach(binding(Consumer::Archive, 1))?;
        let read = archive.next_request()?;
        archive.acknowledge(&ack(&archive, &read))?;
        assert!(pipe.join().unwrap()?);
        assert_eq!(raw.unconfirmed_bytes(), (HEADER + 1) as u64);
        fs::remove_dir_all(root)
    }

    #[test]
    fn reconnect_replays_one_fragmented_http_request_and_reclaims_its_segment() -> io::Result<()> {
        let root = std::env::temp_dir().join(format!(
            "task33-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let tree = TreeRef {
            tree_id: "tree".into(),
            launch_id: "proxy-33".into(),
            tree_generation: 1,
        };
        let config = crate::spool::InstanceConfig::default();
        let mut raw = Spool::open(&root, tree.clone(), &config)?;
        raw.append(&TreeOutputStream::Stdout, false, b"raw-output")?;
        raw.seal()?;
        let raw = RawOutput::new(raw);
        let endpoint = Endpoint::bind(
            &raw,
            base::InstanceAddress {
                device_id: "mac".into(),
                instance_id: "proxy".into(),
            },
            false,
        )?;

        let mut socket = TcpStream::connect(&endpoint.host)?;
        let worker = endpoint.accept()?;
        let body = [0, 13, 10, 255].repeat(FRAGMENT_BYTES / 4 + 1);
        let mut http = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nOrigin: http://{}\r\nContent-Length: {}\r\n\r\n",
            endpoint.path,
            endpoint.host,
            endpoint.host,
            body.len()
        )
        .into_bytes();
        http.extend(body);
        let second = format!(
            "GET {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            endpoint.path, endpoint.host
        );
        socket.write_all(&http)?;
        socket.write_all(second.as_bytes())?;

        let mut old = endpoint.attach(binding(Consumer::Engine, 1))?;
        let first = old.next_request()?;
        assert_eq!(STANDARD.decode(&first.bytes_base64).unwrap(), http);
        let segment = root.join("mcp/0000000000000001.seg");
        assert_eq!(
            fs::metadata(&segment)?.len(),
            (http.len() + 2 * super::super::HEADER) as u64
        );

        let mut engine = endpoint.attach(binding(Consumer::Engine, 2))?;
        let replayed = engine.next_request()?;
        assert_eq!((first.sequence, replayed.sequence), (1, 1));
        assert_eq!(replayed.command_id, first.command_id);
        assert_eq!(replayed.header.request_id, first.header.request_id);
        assert_ne!(
            replayed.header.engine_launch_id,
            first.header.engine_launch_id
        );
        assert_eq!(STANDARD.decode(&replayed.bytes_base64).unwrap(), http);

        let response = b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n\x00\xff!";
        let mut reply = McpReply {
            tree: tree.clone(),
            kind: McpReplyKind::TreeMcpReply,
            header: inbound(&first),
            sequence: 1,
            command_id: first.command_id,
            bytes_base64: STANDARD.encode(response),
        };
        assert!(old.reply(&reply).is_err());
        reply.header = inbound(&replayed);
        engine.reply(&reply)?;
        let mut got = vec![0; response.len()];
        socket.read_exact(&mut got)?;
        assert_eq!(got, response);

        let next = engine.next_request()?;
        assert_eq!(next.sequence, 2);
        assert_eq!(
            STANDARD.decode(&next.bytes_base64).unwrap(),
            second.as_bytes()
        );
        let response2 = b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n";
        engine.reply(&McpReply {
            command_id: next.command_id.clone(),
            sequence: 2,
            header: inbound(&next),
            bytes_base64: STANDARD.encode(response2),
            ..reply
        })?;
        got.clear();
        socket.read_to_end(&mut got)?;
        assert_eq!(got, response2);
        worker.join().unwrap()?;

        engine.acknowledge(&ack(&engine, &replayed))?;
        assert!(segment.is_file());
        assert!(endpoint.attach(binding(Consumer::DriverHost, 2)).is_err());
        let mut archive = endpoint.attach(binding(Consumer::Archive, 2))?;
        let read = archive.next_request()?;
        archive.acknowledge(&ack(&archive, &read))?;
        assert!(!segment.exists());
        assert!(root.join("mcp/0000000000000002.seg").exists());
        assert!(root.join("0000000000000001.seg").exists());
        assert!(raw.positions().iter().all(|p| p.contiguous_through == 0));
        drop(endpoint);
        let recovered = RawOutput::new(Spool::open(&root, tree, &config)?);
        assert_eq!(recovered.unconfirmed_bytes(), raw.unconfirmed_bytes());
        let reopened = Spool::open_mcp(&recovered)?;
        assert!(reopened
            .positions()
            .iter()
            .filter(|p| !matches!(p.consumer, Consumer::DriverHost))
            .all(|p| p.contiguous_through == 1 && p.gaps.is_empty()));
        println!("replayed {} bytes in two fragments, sequence 1, original HTTP response {} bytes; MCP positions [1, 1]; retained request 2 and raw output 1", http.len(), response.len());
        fs::remove_dir_all(root)
    }
}
